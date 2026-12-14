import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACCOUNTS,
  loadConfig,
  ProviderClient,
  ProviderLimiter,
  reconcileWithProvider,
  resetConfigCache,
  signWebhook,
  submitRefund,
  type EffectSink,
  type WebhookPayload,
} from '@tickets/core';
import { WorkerService } from '../../worker/src/worker.service';
import { buy, http, ledgerSum, makeEvent, makeUser, orderStatus, sleep, smallLayout, startStack, stubAction, until, type Stack } from './harness';

const nullSink: EffectSink = { dispatch: async () => undefined };
const count = async (s: Stack, q: Promise<{ n: bigint }[]>) => Number((await q)[0]!.n);

function setRefundFailRate(rate: number): void {
  process.env.PAYSTUB_REFUND_FAIL_RATE = String(rate);
  resetConfigCache();
}

/** Regressions found in review: the per-person limit, cancellation after a partial refund, refund.failed. */
describe('reported bugs stay fixed', () => {
  let s: Stack;
  let w: WorkerService;
  let stopped = false;
  let redis: Redis;
  beforeAll(async () => {
    setRefundFailRate(0);
    s = await startStack();
    w = new WorkerService();
    await w.start({ sweeper: false });
    redis = new Redis(loadConfig().REDIS_URL);
  });
  afterAll(async () => {
    setRefundFailRate(0);
    redis.disconnect();
    if (!stopped) await w.onApplicationShutdown();
    await s.close();
  });

  it('a late payment cannot push a buyer over the per-person limit', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { perUserLimit: 6 });
    const buyer = await makeUser(s.db, 'buyer');

    // order 1: six tickets, waiting for payment; the hold runs out (6 s in tests)
    const first = await buy(buyer, eventId, seatIds.slice(0, 6), { pay: false });
    await sleep(6500);
    // order 2: six more, paid in time
    const second = await buy(buyer, eventId, seatIds.slice(6, 12));
    await until(() => orderStatus(s.db, second.orderId), (st) => st === 'paid');
    // now the first payment arrives: its seats are still free, but the limit is used up
    await stubAction(first.providerId, 'succeed');
    await until(() => orderStatus(s.db, first.orderId), (st) => st === 'refunded');

    const valid = await count(s, s.db.$queryRaw`
      SELECT count(*) AS n FROM tickets t JOIN orders o ON o.id = t.order_id
       WHERE o.user_id = ${buyer.id}::uuid AND t.event_id = ${eventId}::uuid AND t.status = 'valid'`);
    expect(valid).toBe(6);
    const refund = await s.db.$queryRaw<{ amount: number; reason: string }[]>`SELECT amount, reason::text FROM refunds WHERE payment_id = ${first.paymentId}::uuid`;
    const paid = (await s.db.$queryRaw<{ amount: number }[]>`SELECT amount FROM payments WHERE id = ${first.paymentId}::uuid`)[0]!.amount;
    expect(refund).toEqual([{ amount: paid, reason: 'unfulfilled' }]);
    // the seats of the refunded order are free again
    const map = await http<{ seats: { ids: number[]; status: number[] } }>('GET', `/api/events/${eventId}/seats`);
    for (const id of seatIds.slice(0, 6)) expect(map.body.seats.status[map.body.seats.ids.indexOf(id)]).toBe(0);
  });

  it('cancellation after a partial refund returns only the remaining ticket with its fee', async () => {
    const org = await makeUser(s.db, 'organizer');
    // 1 000 ₴ per ticket → service fee 5% = 50 ₴
    const { eventId, seatIds } = await makeEvent(s.db, org, { price: 100_000, layout: smallLayout({ rows: 1, perRow: 10 }) });
    const buyer = await makeUser(s.db, 'buyer');
    const other = await makeUser(s.db, 'buyer');
    const { orderId } = await buy(buyer, eventId, seatIds.slice(0, 2));
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    expect((await s.db.$queryRaw<{ p: number }[]>`SELECT paid_amount AS p FROM orders WHERE id = ${orderId}::uuid`)[0]!.p).toBe(210_000);
    // a buyer who returned all of his tickets before the cancellation gets nothing more
    const solo = await buy(other, eventId, [seatIds[5]!]);
    await until(() => orderStatus(s.db, solo.orderId), (st) => st === 'paid');
    const soloTicket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${solo.orderId}::uuid`)[0]!;
    expect((await http('POST', `/api/tickets/${soloTicket.id}/refund`, { token: other.token, body: {} })).status).toBe(200);

    // the buyer returns one ticket: 1 000 ₴ back, the fee stays
    const ticket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid ORDER BY id LIMIT 1`)[0]!;
    const own = await http<{ amount: number }>('POST', `/api/tickets/${ticket.id}/refund`, { token: buyer.token, body: {} });
    expect(own.status).toBe(200);
    expect(own.body.amount).toBe(100_000);

    const cancel = await http<{ total: number }>('POST', `/api/organizer/events/${eventId}/cancel`, { token: org.token });
    expect(cancel.status).toBeLessThan(300);
    expect(cancel.body.total).toBe(1); // only the order that still has a valid ticket
    const progress = await until(
      () => http<{ status: string; refunded: number }>('GET', `/api/organizer/events/${eventId}/cancellation`, { token: org.token }),
      (r) => r.body.status === 'completed',
      60_000,
      300,
    );
    expect(progress.body.refunded).toBe(1);

    const refunds = await s.db.$queryRaw<{ reason: string; amount: number; ticket_part: number; fee_part: number }[]>`
      SELECT reason::text, amount, ticket_part, fee_part FROM refunds WHERE order_id = ${orderId}::uuid ORDER BY created_at`;
    expect(refunds).toEqual([
      { reason: 'customer', amount: 100_000, ticket_part: 100_000, fee_part: 0 },
      { reason: 'event_cancelled', amount: 105_000, ticket_part: 100_000, fee_part: 5_000 },
    ]);
    // the organizer owes nothing for this event; the service keeps the fee of the ticket returned earlier
    const payable = await s.db.$queryRaw<{ balance: bigint }[]>`SELECT balance FROM ledger_accounts WHERE code = ${ACCOUNTS.organizerPayable(org.id)}`;
    expect(Number(payable[0]!.balance)).toBe(0);
    const fees = await s.db.$queryRaw<{ s: bigint }[]>`
      SELECT coalesce(sum(e.amount), 0) AS s FROM ledger_entries e
        JOIN ledger_accounts a ON a.id = e.account_id JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE a.code = ${ACCOUNTS.serviceFees} AND t.event_id = ${eventId}::uuid`;
    expect(-Number(fees[0]!.s)).toBe(5_000 + 5_000); // one retained fee per buyer who returned a ticket himself
    expect(await ledgerSum(s.db)).toBe(0);
  });

  it('refund.failed marks the refund failed for finance; a retry goes out under a new key and settles once', async () => {
    const org = await makeUser(s.db, 'organizer');
    const fin = await makeUser(s.db, 'finance');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const { orderId } = await buy(buyer, eventId, [seatIds[0]!]);
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');

    setRefundFailRate(1); // the provider refuses every refund for now
    const ticket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`)[0]!;
    expect((await http('POST', `/api/tickets/${ticket.id}/refund`, { token: buyer.token, body: {} })).status).toBe(200);
    const refundId = (await s.db.$queryRaw<{ id: string }[]>`SELECT id::text FROM refunds WHERE order_id = ${orderId}::uuid`)[0]!.id;
    await until(
      () => s.db.$queryRaw<{ status: string }[]>`SELECT status::text FROM refunds WHERE id = ${refundId}::uuid`,
      (r) => r[0]!.status === 'failed',
    );

    // visible to finance: in the jobs panel and as a reconciliation issue; the books still balance
    const jobs = await http<{ stuck: { kind: string; id: string; status: string }[] }>('GET', '/api/finance/jobs', { token: fin.token });
    expect(jobs.body.stuck).toContainEqual(expect.objectContaining({ kind: 'refund', id: refundId, status: 'failed' }));
    type Rec = { ledger: { ok: boolean; pendingRefunds: number; refundsPayableBalance: number }; issues: { kind: string; entityId: string }[] };
    const rec = await http<Rec>('GET', '/api/finance/reconciliation', { token: fin.token });
    expect(rec.body.ledger.ok).toBe(true);
    expect(rec.body.issues).toContainEqual(expect.objectContaining({ kind: 'refund_failed', entityId: refundId }));

    // a notice of a refused round arriving again (duplicate / late) changes nothing once a retry is under way
    setRefundFailRate(0);
    const failedNotice = await s.db.$queryRaw<{ id: string; payment_id: string; idempotency_key: string }[]>`
      SELECT id, payment_id, idempotency_key FROM paystub_refunds WHERE idempotency_key = ${refundId}`;
    expect(failedNotice).toHaveLength(1);
    const { payment_id: paymentId, amount: refundAmount } = (
      await s.db.$queryRaw<{ payment_id: string; amount: number }[]>`SELECT payment_id::text, amount FROM refunds WHERE id = ${refundId}::uuid`
    )[0]!;
    const retry = await http<{ requeued: boolean }>('POST', '/api/finance/jobs/retry', { token: fin.token, body: { kind: 'refund', id: refundId } });
    expect(retry.body.requeued).toBe(true);
    const payload: WebhookPayload = {
      id: `evt_${randomUUID()}`,
      type: 'refund.failed',
      createdAt: new Date().toISOString(),
      data: { paymentId: failedNotice[0]!.payment_id, merchantRef: paymentId, amount: refundAmount, refundId: failedNotice[0]!.id, refundIdempotencyKey: refundId },
    };
    const raw = JSON.stringify(payload);
    const t = String(Math.floor(Date.now() / 1000));
    const hook = await http('POST', '/api/payments/webhook', {
      raw,
      headers: { 'x-paystub-signature': `t=${t},v1=${signWebhook(loadConfig().PAYSTUB_WEBHOOK_SECRET, t, raw)}` },
    });
    expect(hook.status).toBe(200);

    await until(
      () => s.db.$queryRaw<{ status: string; provider_round: number }[]>`SELECT status::text, provider_round FROM refunds WHERE id = ${refundId}::uuid`,
      (r) => r[0]!.status === 'succeeded',
    );
    const atProvider = await s.db.$queryRaw<{ idempotency_key: string; status: string; amount: number }[]>`
      SELECT idempotency_key, status, amount FROM paystub_refunds WHERE idempotency_key LIKE ${refundId + '%'} ORDER BY created_at`;
    expect(atProvider.map((r) => [r.idempotency_key, r.status])).toEqual([
      [refundId, 'failed'],
      [`${refundId}_r1`, 'succeeded'],
    ]);
    const settled = await count(s, s.db.$queryRaw`SELECT count(*) AS n FROM ledger_transactions WHERE refund_id = ${refundId}::uuid AND kind = 'refund_settled'`);
    expect(settled).toBe(1);
    const after = await http<Rec>('GET', '/api/finance/reconciliation', { token: fin.token });
    expect(after.body.ledger.ok).toBe(true);
    expect(after.body.issues.filter((i) => i.entityId === refundId)).toEqual([]);
    expect(await ledgerSum(s.db)).toBe(0);
  });

  it('a lost refund.failed is found by reconciliation', async () => {
    // no worker from here on: this test sends the refund itself
    await w.onApplicationShutdown();
    stopped = true;
    const org = await makeUser(s.db, 'organizer');
    const fin = await makeUser(s.db, 'finance');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const { orderId } = await buy(buyer, eventId, [seatIds[0]!]);
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    const ticket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`)[0]!;
    expect((await http('POST', `/api/tickets/${ticket.id}/refund`, { token: buyer.token, body: {} })).status).toBe(200);
    const refundId = (await s.db.$queryRaw<{ id: string }[]>`SELECT id::text FROM refunds WHERE order_id = ${orderId}::uuid`)[0]!.id;

    // the provider refuses it and its notice goes nowhere (callback to a closed port)
    setRefundFailRate(1);
    const cfg = loadConfig();
    const provider = new ProviderClient(cfg.PAYSTUB_INTERNAL_URL, cfg.PAYSTUB_API_KEY, new ProviderLimiter(redis, cfg.PROVIDER_RPS));
    expect(await submitRefund(s.db, provider, nullSink, refundId, 'http://127.0.0.1:9/lost')).toBe('submitted');
    await until(
      () => s.db.$queryRaw<{ status: string }[]>`SELECT status FROM paystub_refunds WHERE idempotency_key = ${refundId}`,
      (r) => r[0]?.status === 'failed',
    );
    expect((await s.db.$queryRaw<{ status: string }[]>`SELECT status::text FROM refunds WHERE id = ${refundId}::uuid`)[0]!.status).toBe('pending');

    const r = await reconcileWithProvider(s.db, provider, nullSink, cfg.durations, { staleSeconds: 0 });
    expect(r.fixed).toBeGreaterThanOrEqual(1);
    expect((await s.db.$queryRaw<{ status: string }[]>`SELECT status::text FROM refunds WHERE id = ${refundId}::uuid`)[0]!.status).toBe('failed');

    // finance retries; the new round succeeds; nothing is paid twice
    setRefundFailRate(0);
    expect((await http<{ requeued: boolean }>('POST', '/api/finance/jobs/retry', { token: fin.token, body: { kind: 'refund', id: refundId } })).body.requeued).toBe(true);
    await submitRefund(s.db, provider, nullSink, refundId, cfg.PAYSTUB_WEBHOOK_URL);
    await until(
      () => s.db.$queryRaw<{ status: string }[]>`SELECT status::text FROM refunds WHERE id = ${refundId}::uuid`,
      (x) => x[0]!.status === 'succeeded',
    );
    const succeeded = await count(s, s.db.$queryRaw`SELECT count(*) AS n FROM paystub_refunds WHERE idempotency_key LIKE ${refundId + '%'} AND status = 'succeeded'`);
    expect(succeeded).toBe(1);
    expect(await ledgerSum(s.db)).toBe(0);
  });
});
