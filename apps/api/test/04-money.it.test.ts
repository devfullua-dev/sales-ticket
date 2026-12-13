import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finishEvents, ledgerChecks, payoutEvent, withTx, loadConfig, ACCOUNTS } from '@tickets/core';
import { payoutAmount } from '@tickets/shared';
import { API_A, API_B, buy, http, ledgerSum, makeEvent, makeUser, orderStatus, startStack, until, type Stack } from './harness';

/** Invariant 4 / acceptance 9, 18: balanced entries, refunds ≤ paid under concurrency, payout formula. */
describe('money neither appears nor disappears', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('two parallel refund requests on one order never return more than was paid', async () => {
    const org = await makeUser(s.db, 'organizer');
    const fin = await makeUser(s.db, 'finance');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const { orderId } = await buy(buyer, eventId, seatIds.slice(0, 2));
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    const paid = (await s.db.$queryRaw<{ p: number }[]>`SELECT paid_amount AS p FROM orders WHERE id = ${orderId}::uuid`)[0]!.p;

    // finance: two "refund 70%" at once through different api copies
    const part = Math.floor(paid * 0.7);
    const both = await Promise.all([
      http('POST', `/api/finance/orders/${orderId}/refund`, { token: fin.token, body: { amount: part, reason: 'goodwill A' }, key: 'fa' }),
      http('POST', `/api/finance/orders/${orderId}/refund`, { token: fin.token, body: { amount: part, reason: 'goodwill B' }, key: 'fb', base: API_B }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    // buyer refunds of both tickets + a full manual refund, all at once
    const tickets = await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`;
    const storm = await Promise.all([
      ...tickets.map((t, i) => http('POST', `/api/tickets/${t.id}/refund`, { token: buyer.token, body: {}, key: `t${i}`, base: i ? API_B : API_A })),
      http('POST', `/api/finance/orders/${orderId}/refund`, { token: fin.token, body: { reason: 'rest' }, key: 'fc' }),
    ]);
    for (const r of storm) expect(r.status).toBeLessThan(500);
    const sum = await s.db.$queryRaw<{ s: bigint }[]>`SELECT coalesce(sum(amount), 0) AS s FROM refunds WHERE order_id = ${orderId}::uuid`;
    expect(Number(sum[0]!.s)).toBeLessThanOrEqual(paid);
    const o = await s.db.$queryRaw<{ refunded_amount: number }[]>`SELECT refunded_amount FROM orders WHERE id = ${orderId}::uuid`;
    expect(o[0]!.refunded_amount).toBe(Number(sum[0]!.s));
  });

  it('every transaction sums to zero and the payout equals sales − refunds − commission', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { startsInSeconds: 30 * 24 * 3600 });
    const buyers = [await makeUser(s.db, 'buyer'), await makeUser(s.db, 'buyer'), await makeUser(s.db, 'buyer')];
    const orders = [];
    for (const [i, b] of buyers.entries()) orders.push(await buy(b, eventId, seatIds.slice(i * 2, i * 2 + 2)));
    for (const o of orders) await until(() => orderStatus(s.db, o.orderId), (st) => st === 'paid');
    const t = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orders[0]!.orderId}::uuid LIMIT 1`)[0]!;
    expect((await http('POST', `/api/tickets/${t.id}/refund`, { token: buyers[0]!.token, body: {} })).status).toBe(200);

    // the show happened long enough ago → finished → payout (delay shortened in tests)
    await s.db.$executeRaw`UPDATE events SET sales_start_at = now() - interval '9 days', starts_at = now() - interval '7 hours' WHERE id = ${eventId}::uuid`;
    await withTx(s.db, (tx) => finishEvents(tx));
    expect(await withTx(s.db, (tx) => payoutEvent(tx, eventId, loadConfig().durations))).toBe('paid');
    expect(await withTx(s.db, (tx) => payoutEvent(tx, eventId, loadConfig().durations))).toBe('noop');

    const sums = (
      await s.db.$queryRaw<{ sales: bigint; refunds: bigint }[]>`
        SELECT (SELECT coalesce(sum(i.price - i.discount), 0) FROM order_items i JOIN orders o ON o.id = i.order_id
                 WHERE o.event_id = ${eventId}::uuid AND o.paid_at IS NOT NULL) AS sales,
               (SELECT coalesce(sum(r.ticket_part), 0) FROM refunds r JOIN orders o ON o.id = r.order_id
                 WHERE o.event_id = ${eventId}::uuid) AS refunds`
    )[0]!;
    const expected = payoutAmount(Number(sums.sales), Number(sums.refunds));
    const payout = (await s.db.$queryRaw<{ amount: number; commission: number }[]>`SELECT amount, commission FROM payouts WHERE event_id = ${eventId}::uuid`)[0]!;
    expect(payout.amount).toBe(expected.payout);
    expect(payout.commission).toBe(expected.commission);
    const orgBalance = await s.db.$queryRaw<{ balance: bigint }[]>`SELECT balance FROM ledger_accounts WHERE code = ${ACCOUNTS.organizerPayable(org.id)}`;
    expect(Number(orgBalance[0]!.balance)).toBe(0);

    expect(await ledgerSum(s.db)).toBe(0);
    const unbalanced = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (SELECT transaction_id FROM ledger_entries GROUP BY transaction_id HAVING sum(amount) <> 0) x`;
    expect(Number(unbalanced[0]!.n)).toBe(0);
    expect((await ledgerChecks(s.db)).ok).toBe(true);
  });

  it('an unbalanced transaction is rejected by the database itself', async () => {
    await expect(
      s.db.$transaction(async (tx) => {
        const t = await tx.$queryRaw<{ id: bigint }[]>`
          INSERT INTO ledger_transactions (kind, idempotency_key) VALUES ('payment_captured', ${'broken-' + Date.now()}) RETURNING id`;
        const acc = await tx.$queryRaw<{ id: bigint }[]>`SELECT id FROM ledger_accounts WHERE code = ${ACCOUNTS.providerCash}`;
        await tx.$executeRaw`INSERT INTO ledger_entries (transaction_id, account_id, amount) VALUES (${t[0]!.id}, ${acc[0]!.id}, 100)`;
      }),
    ).rejects.toThrow();
  });
});
