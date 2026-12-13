import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, runMassCancellation } from '@tickets/core';
import { WorkerService } from '../../worker/src/worker.service';
import { buy, http, ledgerSum, makeEvent, makeUser, makeUsers, orderStatus, sleep, smallLayout, startStack, until, type Stack } from './harness';

/**
 * Invariants 7, 8, 9, 12 / acceptance 10, 13, 14, 15: the worker can die at any moment, Redis can be
 * wiped, two workers can run at once — and every operation still happens exactly once.
 */
describe('background work survives crashes and Redis loss', () => {
  let s: Stack;
  let redis: Redis;
  const workers: WorkerService[] = [];
  beforeAll(async () => {
    s = await startStack();
    redis = new Redis(loadConfig().REDIS_URL);
  });
  afterAll(async () => {
    for (const w of workers) await w.onApplicationShutdown();
    redis.disconnect();
    await s.close();
  });

  it('mass cancellation: sales stop at once; crash mid-way + FLUSHALL + two workers → every order refunded exactly once', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { layout: smallLayout({ rows: 5, perRow: 10 }) });
    const buyers = await makeUsers(s.db, 'buyer', 41);
    const orders = await Promise.all(buyers.slice(0, 40).map((b, i) => buy(b, eventId, [seatIds[i]!])));
    for (const o of orders) await until(() => orderStatus(s.db, o.orderId), (st) => st === 'paid');
    const paidTotal = Number((await s.db.$queryRaw<{ s: bigint }[]>`SELECT sum(paid_amount) AS s FROM orders WHERE event_id = ${eventId}::uuid`)[0]!.s);

    const cancel = await http<{ total: number; status: string }>('POST', `/api/organizer/events/${eventId}/cancel`, { token: org.token });
    expect(cancel.status).toBeLessThan(300);
    expect(cancel.body.total).toBe(40);
    // sales stop immediately
    const late = await http('POST', `/api/events/${eventId}/holds`, { token: buyers[40]!.token, body: { seatIds: [seatIds[45]] } });
    expect(late.status).toBe(409);
    expect(late.body.error?.code).toBe('EVENT_NOT_ON_SALE');
    // ...and so do transfers (the ticket is still valid: its refund has not run yet)
    const t = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orders[39]!.orderId}::uuid`)[0]!;
    const transfer = await http('POST', `/api/tickets/${t.id}/transfer`, { token: buyers[39]!.token, body: { email: buyers[40]!.email } });
    expect(transfer.status).toBe(409);

    // a worker starts the job and "dies" after 15 orders (no cleanup, no graceful stop)
    const crashing = new WorkerService();
    workers.push(crashing);
    let batches = 0;
    await runMassCancellation(crashing.db, crashing.sink, eventId, { batchSize: 5, shouldStop: () => batches++ >= 3 });
    const partial = Number((await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.event_id = ${eventId}::uuid`)[0]!.n);
    expect(partial).toBe(15);

    // Redis loses everything: queued jobs, the mass-cancel job, rate-limit counters
    await redis.flushall();
    await s.db.$executeRaw`UPDATE cancellations SET heartbeat_at = now() - interval '1 minute', started_at = now() - interval '1 minute' WHERE event_id = ${eventId}::uuid`;

    // two fresh workers side by side
    for (let i = 0; i < 2; i++) {
      const w = new WorkerService();
      workers.push(w);
      await w.start();
    }
    const progress = await until(
      () => http<{ total: number; refunded: number; status: string }>('GET', `/api/organizer/events/${eventId}/cancellation`, { token: org.token }),
      (r) => r.body.status === 'completed',
      90_000,
      500,
    );
    expect(progress.body.refunded).toBe(40);
    await until(
      () => s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.event_id = ${eventId}::uuid AND r.status <> 'succeeded'`,
      (r) => Number(r[0]!.n) === 0,
      90_000,
      500,
    );

    const perOrder = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.event_id = ${eventId}::uuid GROUP BY r.order_id`;
    expect(perOrder).toHaveLength(40);
    for (const p of perOrder) expect(Number(p.n)).toBe(1);
    // the provider saw exactly one refund per payment, for the full amount
    const provider = await s.db.$queryRaw<{ n: bigint; s: bigint }[]>`
      SELECT count(*) AS n, sum(r.amount) AS s FROM paystub_refunds r
        JOIN paystub_payments p ON p.id = r.payment_id
        JOIN payments mp ON mp.provider_payment_id = p.id
        JOIN orders o ON o.id = mp.order_id
       WHERE o.event_id = ${eventId}::uuid`;
    expect(Number(provider[0]!.n)).toBe(40);
    expect(Number(provider[0]!.s)).toBe(paidTotal);
    const valid = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE event_id = ${eventId}::uuid AND status = 'valid'`;
    expect(Number(valid[0]!.n)).toBe(0);
    expect(await ledgerSum(s.db)).toBe(0);

    // cancelling again changes nothing
    const again = await http('POST', `/api/organizer/events/${eventId}/cancel`, { token: org.token });
    expect(again.status).toBeLessThan(300);
    await sleep(1500);
    const after = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.event_id = ${eventId}::uuid`;
    expect(Number(after[0]!.n)).toBe(40);
  });

  it('after FLUSHALL overdue holds still end and the queue order is intact (state lives in Postgres)', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { queueThreshold: 1, queueCapacity: 1 });
    const [a, b, c] = await makeUsers(s.db, 'buyer', 3);
    for (const u of [a!, b!, c!]) expect((await http('POST', `/api/events/${eventId}/queue`, { token: u.token })).status).toBe(200);
    const before = await s.db.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM queue_entries WHERE event_id = ${eventId}::uuid ORDER BY id`;
    const admitted = await s.db.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM queue_entries WHERE event_id = ${eventId}::uuid AND status = 'admitted'`;
    const first = [a!, b!, c!].find((u) => u.id === admitted[0]!.user_id)!;
    const hold = await http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: first.token, body: { seatIds: [seatIds[0]] } });
    expect(hold.status).toBe(201);
    await redis.flushall();
    const order = await until(() => orderStatus(s.db, hold.body.orderId), (st) => st === 'expired', 30_000, 250);
    expect(order).toBe('expired');
    const afterIds = await s.db.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM queue_entries WHERE event_id = ${eventId}::uuid ORDER BY id`;
    expect(afterIds.map((r) => r.user_id)).toEqual(before.map((r) => r.user_id));
    // the next in line is admitted by the sweeper even though Redis forgot everything
    const next = await until(
      () => s.db.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM queue_entries WHERE event_id = ${eventId}::uuid AND status = 'admitted'`,
      (r) => r.length === 1 && r[0]!.user_id !== first.id,
      30_000,
      250,
    );
    expect(next[0]!.user_id).toBe(before.map((r) => r.user_id).filter((u) => u !== first.id)[0]);
  });

  it('a job that keeps failing is stored in Postgres and visible to finance, who can retry it', async () => {
    const fin = await makeUser(s.db, 'finance');
    const q = new Queue('maintenance', { connection: { url: loadConfig().REDIS_URL } });
    await q.add('definitely-unknown-job', { probe: true }, { jobId: `probe_${Date.now()}`, attempts: 1 });
    await q.close();
    const row = await until(
      () => s.db.$queryRaw<{ id: bigint; job_name: string }[]>`SELECT id, job_name FROM job_failures WHERE job_name = 'definitely-unknown-job'`,
      (r) => r.length === 1,
    );
    const jobs = await http<{ failures: { id: string; jobName: string }[] }>('GET', '/api/finance/jobs', { token: fin.token });
    expect(jobs.status).toBe(200);
    expect(jobs.body.failures.some((f) => f.jobName === 'definitely-unknown-job')).toBe(true);
    const retry = await http('POST', '/api/finance/jobs/retry', { token: fin.token, body: { kind: 'failure', id: String(row[0]!.id) } });
    expect(retry.status).toBeLessThan(500);
  });
});
