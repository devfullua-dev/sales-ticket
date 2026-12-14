import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, ProviderClient, ProviderLimiter, reconcileWithProvider, resetConfigCache, type EffectSink } from '@tickets/core';
import { WorkerService } from '../../worker/src/worker.service';
import { buy, http, ledgerSum, makeEvent, makeUser, makeUsers, smallLayout, startStack, until, type Stack } from './harness';

const nullSink: EffectSink = { dispatch: async () => undefined };

/** Acceptance 8, 11 (chaos part): drops, duplicates, delays, bogus "failed", bad signatures and 503s. */
describe('payment stub in chaos mode', () => {
  let s: Stack;
  let w: WorkerService;
  let redis: Redis;
  beforeAll(async () => {
    process.env.PAYSTUB_CHAOS = 'true';
    resetConfigCache();
    s = await startStack();
    w = new WorkerService();
    await w.start({ sweeper: false });
    redis = new Redis(loadConfig().REDIS_URL);
  });
  afterAll(async () => {
    process.env.PAYSTUB_CHAOS = 'false';
    resetConfigCache();
    redis.disconnect();
    await w.onApplicationShutdown();
    await s.close();
  });

  it('every payment and refund is counted exactly once; lost notifications are found by reconciliation', async () => {
    const org = await makeUser(s.db, 'organizer');
    const fin = await makeUser(s.db, 'finance');
    const { eventId, seatIds } = await makeEvent(s.db, org, { layout: smallLayout({ rows: 3, perRow: 10 }) });
    const buyers = await makeUsers(s.db, 'buyer', 25);
    const orders = await Promise.all(buyers.map((b, i) => buy(b, eventId, [seatIds[i]!])));
    const cfg = loadConfig();
    const provider = new ProviderClient(cfg.PAYSTUB_INTERNAL_URL, cfg.PAYSTUB_API_KEY, new ProviderLimiter(redis, cfg.PROVIDER_RPS));
    const settle = async () => {
      await reconcileWithProvider(s.db, provider, nullSink, cfg.durations, { staleSeconds: 0 });
    };
    await until(
      async () => {
        await settle();
        return s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM orders WHERE id = ANY(${orders.map((o) => o.orderId)}::uuid[]) AND status = 'paid'`;
      },
      (r) => Number(r[0]!.n) === 25,
      90_000,
      2000,
    );
    // refunds of 10 orders through the provider (refund webhooks are chaotic too)
    for (const o of orders.slice(0, 10)) {
      const r = await http('POST', `/api/finance/orders/${o.orderId}/refund`, { token: fin.token, body: { reason: 'chaos' }, key: `chaos-${o.orderId}` });
      expect(r.status).toBe(200);
    }
    await until(
      async () => {
        await settle();
        return s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM refunds WHERE order_id = ANY(${orders.map((o) => o.orderId)}::uuid[]) AND status = 'succeeded'`;
      },
      (r) => Number(r[0]!.n) === 10,
      90_000,
      2000,
    );
    const captures = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM ledger_transactions WHERE order_id = ANY(${orders.map((o) => o.orderId)}::uuid[]) AND kind = 'payment_captured'`;
    expect(Number(captures[0]!.n)).toBe(25);
    const tickets = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE event_id = ${eventId}::uuid`;
    expect(Number(tickets[0]!.n)).toBe(25);
    const providerRefunds = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM paystub_refunds r JOIN payments p ON p.provider_payment_id = r.payment_id WHERE p.order_id = ANY(${orders.map((o) => o.orderId)}::uuid[])`;
    expect(Number(providerRefunds[0]!.n)).toBe(10);
    expect(await ledgerSum(s.db)).toBe(0);
    // a refund that was flagged as stuck and completed later leaves finance's list on the next pass
    const done = (await s.db.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM refunds WHERE order_id = ANY(${orders.map((o) => o.orderId)}::uuid[]) AND status = 'succeeded' LIMIT 1`)[0]!;
    await s.db.$executeRaw`
      INSERT INTO reconciliation_issues (kind, entity_id, local_status, provider_status, detail)
      VALUES ('refund_stuck', ${done.id}, 'pending', 'unknown', 'operation pending for too long')`;
    await settle();
    const stale = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM reconciliation_issues WHERE entity_id = ${done.id} AND resolved_at IS NULL`;
    expect(Number(stale[0]!.n)).toBe(0);
    // the stub really did answer 503 to some calls — and nothing was lost or doubled because of it
    // (a rare 429 is possible here since four apps share one event loop; it is retried the same way)
    const health = await http<{ rateLimited: number; unavailable: number }>('GET', '/stub/health', { base: 'http://localhost:4201' });
    expect(health.body.unavailable).toBeGreaterThan(0);
  });
});

/** Acceptance 19 (API side): 10 000-seat map and 90-day reports. */
describe('speed', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('the 10 000-seat map is served fast and reports answer quickly', async () => {
    const org = await makeUser(s.db, 'organizer');
    const fin = await makeUser(s.db, 'finance');
    const { eventId } = await makeEvent(s.db, org, { layout: { ...smallLayout({ rows: 100, perRow: 100 }), width: 1600 } });
    await http('GET', `/api/events/${eventId}/seats`); // warm-up
    const t0 = Date.now();
    const map = await http<{ seats: { ids: number[] } }>('GET', `/api/events/${eventId}/seats`);
    expect(map.body.seats.ids).toHaveLength(10_000);
    expect(Date.now() - t0).toBeLessThan(200);
    const t1 = Date.now();
    expect((await http('GET', `/api/organizer/events/${eventId}/stats`, { token: org.token })).status).toBe(200);
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    expect((await http('GET', `/api/finance/report?from=${day(-90)}&to=${day(0)}`, { token: fin.token })).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(1000);
    const t2 = Date.now();
    expect((await http('GET', '/api/events?q=IT&page=1')).status).toBe(200);
    expect(Date.now() - t2).toBeLessThan(200);
  });
});
