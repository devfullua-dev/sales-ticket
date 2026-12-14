import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Effects, loadConfig, ProviderClient, ProviderError, ProviderLimiter, reconcileWithProvider, signWebhook, type EffectSink, type WebhookPayload } from '@tickets/core';
import { Redis } from 'ioredis';
import { API_B, buy, http, makeEvent, makeUser, makeUsers, orderStatus, startStack, until, type Stack } from './harness';

function signed(payload: WebhookPayload, opts: { bad?: boolean } = {}) {
  const raw = JSON.stringify(payload);
  const t = String(Math.floor(Date.now() / 1000));
  const v1 = opts.bad ? '0'.repeat(64) : signWebhook(loadConfig().PAYSTUB_WEBHOOK_SECRET, t, raw);
  return { raw, headers: { 'x-paystub-signature': `t=${t},v1=${v1}` } };
}

const nullSink: EffectSink = { dispatch: async (_fx: Effects) => undefined };

/** Invariants 5, 6, 10 / acceptance 8, 11, 12: webhooks, idempotency, provider rate limit. */
describe('payment notifications and idempotency', () => {
  let s: Stack;
  let redis: Redis;
  beforeAll(async () => {
    s = await startStack();
    redis = new Redis(loadConfig().REDIS_URL);
  });
  afterAll(async () => {
    redis.disconnect();
    await s.close();
  });

  async function pendingOrder() {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const r = await buy(buyer, eventId, seatIds.slice(0, 2), { pay: false });
    const amount = (await s.db.$queryRaw<{ amount: number }[]>`SELECT amount FROM payments WHERE id = ${r.paymentId}::uuid`)[0]!.amount;
    return { ...r, amount, buyer, eventId };
  }

  it('a badly signed webhook is rejected with 401 and changes nothing', async () => {
    const o = await pendingOrder();
    const { raw, headers } = signed(
      { id: `evt_${randomUUID()}`, type: 'payment.succeeded', createdAt: new Date().toISOString(), data: { paymentId: o.providerId, merchantRef: o.paymentId, amount: o.amount } },
      { bad: true },
    );
    const r = await http('POST', '/api/payments/webhook', { raw, headers });
    expect(r.status).toBe(401);
    expect(r.body.error?.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(await orderStatus(s.db, o.orderId)).toBe('awaiting_payment');
  });

  it('the same "succeeded" delivered 5 times in parallel issues tickets once; a late "failed" does not undo it', async () => {
    const o = await pendingOrder();
    await s.db.$executeRaw`UPDATE paystub_payments SET status = 'succeeded' WHERE id = ${o.providerId}`;
    const payload: WebhookPayload = {
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      data: { paymentId: o.providerId, merchantRef: o.paymentId, amount: o.amount },
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => {
        const { raw, headers } = signed(payload);
        return http('POST', '/api/payments/webhook', { raw, headers, base: i % 2 ? API_B : undefined });
      }),
    );
    for (const r of results) expect(r.status).toBe(200);
    expect(await orderStatus(s.db, o.orderId)).toBe('paid');
    const tickets = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE order_id = ${o.orderId}::uuid`;
    expect(Number(tickets[0]!.n)).toBe(2);
    const captures = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM ledger_transactions WHERE order_id = ${o.orderId}::uuid AND kind = 'payment_captured'`;
    expect(Number(captures[0]!.n)).toBe(1);

    const late = signed({ ...payload, id: `evt_${randomUUID()}`, type: 'payment.failed' });
    expect((await http('POST', '/api/payments/webhook', late)).status).toBe(200);
    expect(await orderStatus(s.db, o.orderId)).toBe('paid');
  });

  it('a lost webhook is recovered by reconciliation with the provider', async () => {
    const o = await pendingOrder();
    // the provider has the money, but its notification never arrived
    await s.db.$executeRaw`UPDATE paystub_payments SET status = 'succeeded' WHERE id = ${o.providerId}`;
    expect(await orderStatus(s.db, o.orderId)).toBe('awaiting_payment');
    const cfg = loadConfig();
    const provider = new ProviderClient(cfg.PAYSTUB_INTERNAL_URL, cfg.PAYSTUB_API_KEY, new ProviderLimiter(redis, cfg.PROVIDER_RPS));
    const r = await reconcileWithProvider(s.db, provider, nullSink, cfg.durations, { staleSeconds: 0 });
    expect(r.fixed).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(s.db, o.orderId)).toBe('paid');
  });

  it('reconciliation keeps going when the provider answers 503: one pass recovers every lost webhook', async () => {
    const lost = await Promise.all(Array.from({ length: 6 }, () => pendingOrder()));
    for (const o of lost) await s.db.$executeRaw`UPDATE paystub_payments SET status = 'succeeded' WHERE id = ${o.providerId}`;
    const cfg = loadConfig();
    const real = new ProviderClient(cfg.PAYSTUB_INTERNAL_URL, cfg.PAYSTUB_API_KEY, new ProviderLimiter(redis, cfg.PROVIDER_RPS));
    // every second call fails like the chaos stub does; before the fix the first 503 aborted the whole pass
    let calls = 0;
    const flaky = new Proxy(real, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function' || !['getPayment', 'getRefund', 'listPayments'].includes(String(prop))) return value;
        return (...args: unknown[]) => {
          if (++calls % 2 === 1) return Promise.reject(new ProviderError('provider responded 503', 503));
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const r = await reconcileWithProvider(s.db, flaky, nullSink, cfg.durations, { staleSeconds: 0 });
    expect(calls).toBeGreaterThan(lost.length);
    for (const o of lost) expect(await orderStatus(s.db, o.orderId)).toBe('paid');
    expect(r.failed).toBe(0);
  });

  it('the same Idempotency-Key replays the stored answer; the same key with another body is refused', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const key = randomUUID();
    const body = { seatIds: [seatIds[0]] };
    const [a, b] = await Promise.all([
      http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body, key }),
      http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body, key, base: API_B }),
    ]);
    const statuses = [a.status, b.status].sort();
    // either both answered with the same stored result, or the second saw the first still running
    expect(statuses[0]).toBe(201);
    const replay = await http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body, key });
    expect(replay.status).toBe(201);
    expect(replay.body.orderId).toBe(a.status === 201 ? a.body.orderId : b.body.orderId);
    const held = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.user_id = ${buyer.id}::uuid`;
    expect(Number(held[0]!.n)).toBe(1);
    const other = await http('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body: { seatIds: [seatIds[1]] }, key });
    expect(other.status).toBe(422);
    expect(other.body.error?.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('a checkout storm never exceeds the provider rate limit (no 429 from the stub)', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { perUserLimit: 1 });
    const before = (await http<{ rateLimited: number }>('GET', '/stub/health', { base: 'http://localhost:4201' })).body.rateLimited;
    const buyers = await makeUsers(s.db, 'buyer', 30);
    const results = await Promise.all(buyers.map((b, i) => buy(b, eventId, [seatIds[i]!], { pay: false }).then(() => 'ok', (e: Error) => e.message)));
    expect(results.filter((r) => r === 'ok')).toHaveLength(30);
    const after = (await http<{ rateLimited: number }>('GET', '/stub/health', { base: 'http://localhost:4201' })).body.rateLimited;
    expect(after - before).toBe(0);
  });
});

/** Invariant 13 / acceptance 19, 20: one error envelope, documented in OpenAPI; access is enforced on the server. */
describe('errors and access', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('validation errors come in the common envelope with field details and a request id', async () => {
    const r = await http<{ requestId: string }>('POST', '/api/auth/register', { body: { email: 'not-an-email', password: '1', name: '' } });
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(r.body.error?.details)).toContain('email');
    expect(r.body.requestId).toBeTruthy();
    const nf = await http('GET', `/api/events/${randomUUID()}`);
    expect(nf.status).toBe(404);
    expect(nf.body.error?.code).toBe('NOT_FOUND');
    const unauth = await http('GET', '/api/orders');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error?.code).toBe('UNAUTHORIZED');
  });

  it('cross-user, cross-organizer and role checks are done by the API', async () => {
    const [orgA, orgB] = [await makeUser(s.db, 'organizer'), await makeUser(s.db, 'organizer')];
    const [buyer, other] = [await makeUser(s.db, 'buyer'), await makeUser(s.db, 'buyer')];
    const ctl = await makeUser(s.db, 'controller');
    const { eventId, seatIds } = await makeEvent(s.db, orgA);
    const { orderId } = await buy(buyer, eventId, [seatIds[0]!]);
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    const ticket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`)[0]!;

    // someone else's resources are not revealed
    expect([403, 404]).toContain((await http('GET', `/api/orders/${orderId}`, { token: other.token })).status);
    // someone else's resources are not revealed
    expect([403, 404]).toContain((await http('GET', `/api/tickets/${ticket.id}`, { token: other.token })).status);
    // someone else's resources are not revealed
    expect([403, 404]).toContain((await http('POST', `/api/tickets/${ticket.id}/refund`, { token: other.token, body: {} })).status);
    expect((await http('GET', `/api/organizer/events/${eventId}/stats`, { token: orgB.token })).status).toBe(403);
    expect((await http('POST', `/api/organizer/events/${eventId}/cancel`, { token: orgB.token })).status).toBe(403);
    expect((await http('GET', '/api/finance/report?from=2026-01-01&to=2026-12-31', { token: orgA.token })).status).toBe(403);
    expect((await http('POST', `/api/checkin/${eventId}`, { token: buyer.token, body: { code: 'T1-abc-def', gate: 'A' } })).status).toBe(403);
    // a controller not assigned to this event
    expect((await http('POST', `/api/checkin/${eventId}`, { token: ctl.token, body: { code: 'T1-abc-def', gate: 'A' } })).status).toBe(403);
    expect((await http('POST', `/api/organizer/events/${eventId}/controllers`, { token: orgA.token, body: { email: ctl.email } })).status).toBeLessThan(300);
    expect((await http('POST', `/api/checkin/${eventId}`, { token: ctl.token, body: { code: 'T1-abc-def', gate: 'A' } })).status).toBe(200);
  });

  it('the OpenAPI document (generated, checked in CI) describes the error envelope', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const doc = JSON.parse(readFileSync(join(__dirname, '..', '..', 'web', 'src', 'api', 'openapi.json'), 'utf8')) as { components: { schemas: Record<string, unknown> }; paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    expect(doc.components.schemas.ErrorEnvelope).toBeTruthy();
    expect(Object.keys(doc.paths['/api/events/{id}/holds']!.post!.responses)).toEqual(expect.arrayContaining(['400', '409']));
  });
});
