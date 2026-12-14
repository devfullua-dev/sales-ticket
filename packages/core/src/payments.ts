import { randomUUID } from 'node:crypto';
import type { RuleDurations } from '@tickets/shared';
import { priceOrder, rooms, WS } from '@tickets/shared';
import { advisoryXactLock, type Tx } from './db';
import { conflict, forbidden, notFound } from './errors';
import { Effects, QUEUES, jobIds } from './effects';
import { ACCOUNTS, postLedger } from './ledger';
import { addHistory, enqueueEmail, SYSTEM } from './outbox';
import { lockEventForSale, lockOrder, placesOfUser } from './orders';
import { newNonce } from './qr';
import { closeSlotForOrder } from './queue';
import { recordSeatChange, syncSoldOut } from './seats';

export type CheckoutPlan = { orderId: string; paymentId: string; amount: number; payUrl: string | null; needsProvider: boolean };

/**
 * Freezes the order price (promo allocation per line, service fee) and opens a payment.
 * Repeating checkout returns the same open payment, so double clicks / retries never create two.
 */
export async function prepareCheckout(tx: Tx, userId: string, orderId: string): Promise<CheckoutPlan> {
  // lock order: event first, then the order — the same order as holds and cancellation, so a
  // checkout racing an event cancellation waits instead of deadlocking (an order's event never changes)
  const owner = (await tx.$queryRaw<{ event_id: string }[]>`SELECT event_id FROM orders WHERE id = ${orderId}::uuid`)[0];
  if (!owner) throw notFound('Order');
  await tx.$queryRaw`SELECT 1 FROM events WHERE id = ${owner.event_id}::uuid FOR SHARE`;
  const order = await lockOrder(tx, orderId);
  if (order.user_id !== userId) throw forbidden();
  if (order.status !== 'holding' && order.status !== 'awaiting_payment') {
    throw conflict('ORDER_NOT_MODIFIABLE', `Order is ${order.status}`);
  }
  if (order.hold_expires_at <= order.now) throw conflict('HOLD_EXPIRED', 'Hold has expired');
  await lockEventForSale(tx, order.event_id);

  if (order.status === 'awaiting_payment') {
    const last = (
      await tx.$queryRaw<{ id: string; status: string; pay_url: string | null; amount: number }[]>`
        SELECT id, status::text, pay_url, amount FROM payments WHERE order_id = ${orderId}::uuid ORDER BY created_at DESC LIMIT 1`
    )[0];
    if (last && last.status === 'pending') {
      return { orderId, paymentId: last.id, amount: last.amount, payUrl: last.pay_url, needsProvider: !last.pay_url };
    }
  } else {
    const items = await tx.$queryRaw<{ id: bigint; price: number }[]>`
      SELECT id, price FROM order_items WHERE order_id = ${orderId}::uuid ORDER BY id`;
    if (items.length === 0) throw conflict('ORDER_EMPTY', 'Add at least one seat');
    const promo = order.promo_code_id
      ? (await tx.$queryRaw<{ kind: 'percent' | 'fixed'; value: number }[]>`
          SELECT kind::text AS kind, value FROM promo_codes WHERE id = ${order.promo_code_id}::uuid`)[0]
      : null;
    const totals = priceOrder(items.map((i) => i.price), promo ?? null);
    for (const [idx, item] of items.entries()) {
      const line = totals.lines[idx]!;
      await tx.$executeRaw`UPDATE order_items SET discount = ${line.discount}, fee = ${line.fee} WHERE id = ${item.id}`;
    }
    await tx.$executeRaw`
      UPDATE orders SET status = 'awaiting_payment', subtotal = ${totals.subtotal}, discount = ${totals.discount},
             service_fee = ${totals.serviceFee}, total = ${totals.total}, updated_at = now()
       WHERE id = ${orderId}::uuid`;
    await addHistory(tx, orderId, 'checkout', { id: userId, role: 'buyer' }, { total: totals.total });
    order.total = totals.total;
  }
  const paymentId = randomUUID();
  await tx.$executeRaw`INSERT INTO payments (id, order_id, amount) VALUES (${paymentId}::uuid, ${orderId}::uuid, ${order.total})`;
  return { orderId, paymentId, amount: order.total, payUrl: null, needsProvider: true };
}

type PaymentRow = { id: string; order_id: string; amount: number; status: string; processed_at: Date | null };
type EventInfo = { id: string; organizer_id: string; title: string; status: string; starts_at: Date };

async function eventInfo(tx: Tx, eventId: string): Promise<EventInfo> {
  const ev = (
    await tx.$queryRaw<EventInfo[]>`SELECT id, organizer_id, title, status::text, starts_at FROM events WHERE id = ${eventId}::uuid`
  )[0];
  if (!ev) throw notFound('Event');
  return ev;
}

async function userEmail(tx: Tx, userId: string): Promise<string> {
  const u = (await tx.$queryRaw<{ email: string }[]>`SELECT email FROM users WHERE id = ${userId}::uuid`)[0];
  return u?.email ?? 'unknown@tickets.local';
}

/**
 * Handles "payment succeeded" from a webhook or from reconciliation. Exactly once:
 * the payment row is locked and `processed_at` marks completion; replays are no-ops.
 *  - hold still valid (or seats still free after expiry) → tickets are issued;
 *  - seats taken / event cancelled / promo exhausted → the full amount is refunded automatically;
 *  - order already paid by another payment → the duplicate payment is refunded.
 */
export async function processPaymentSucceeded(tx: Tx, effects: Effects, paymentId: string, d: RuleDurations): Promise<'issued' | 'refunded' | 'noop'> {
  const payment = (
    await tx.$queryRaw<PaymentRow[]>`
      SELECT id, order_id, amount, status::text, processed_at FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`
  )[0];
  if (!payment) throw notFound('Payment');
  if (payment.processed_at) return 'noop';
  await tx.$executeRaw`
    UPDATE payments SET status = 'succeeded', processed_at = now(), updated_at = now() WHERE id = ${paymentId}::uuid`;

  // Same per-buyer lock as holds, taken before the order row (same order as holdSeats → no deadlock):
  // a late payment is checked against the buyer's other orders that were placed meanwhile.
  const owner = (
    await tx.$queryRaw<{ user_id: string; event_id: string }[]>`SELECT user_id, event_id FROM orders WHERE id = ${payment.order_id}::uuid`
  )[0];
  if (!owner) throw notFound('Order');
  await advisoryXactLock(tx, `user-event:${owner.user_id}:${owner.event_id}`);
  const order = await lockOrder(tx, payment.order_id);
  const ev = await eventInfo(tx, order.event_id);
  const buyer = { id: order.user_id, role: 'buyer' as const };
  await addHistory(tx, order.id, 'payment_succeeded', SYSTEM, { paymentId, amount: payment.amount });

  if (['paid', 'partially_refunded', 'refunded'].includes(order.status)) {
    await refundUnfulfilled(tx, effects, order.id, ev, payment, 'duplicate_payment', false);
    return 'refunded';
  }

  let ok = payment.amount === order.total && ['on_sale', 'sold_out', 'rescheduled'].includes(ev.status);
  const items = await tx.$queryRaw<{ id: bigint; event_seat_id: bigint; price: number; discount: number; fee: number }[]>`
    SELECT id, event_seat_id, price, discount, fee FROM order_items WHERE order_id = ${order.id}::uuid ORDER BY event_seat_id`;
  if (ok) {
    const seatIds = items.map((i) => i.event_seat_id);
    // Lock seats; they must still be ours, or free again after our hold expired.
    const seats = await tx.$queryRaw<{ id: bigint; ok: boolean }[]>`
      SELECT id,
             (state = 'free' AND (hold_order_id = ${order.id}::uuid
               OR ((hold_order_id IS NULL OR hold_expires_at <= now()) AND NOT reserved_for_waitlist))) AS ok
        FROM event_seats WHERE id = ANY(${seatIds}::bigint[]) ORDER BY id FOR UPDATE`;
    ok = seats.length === items.length && seats.every((s) => s.ok);
  }
  const late = order.status === 'expired' || order.hold_expires_at <= order.now;
  if (ok && late) {
    // The hold ended, so this order no longer counted towards the per-person limit; the buyer may
    // have bought more since. Tickets are issued only if the limit still holds — otherwise refund.
    const limit = (await tx.$queryRaw<{ per_user_limit: number }[]>`SELECT per_user_limit FROM events WHERE id = ${order.event_id}::uuid`)[0]!;
    ok = (await placesOfUser(tx, order.user_id, order.event_id)) + items.length <= limit.per_user_limit;
  }
  if (ok && order.status === 'expired' && order.promo_code_id) {
    // the promo use was returned on expiry; take it again or refund
    ok = (await tx.$executeRaw`
      UPDATE promo_codes SET used_count = used_count + 1 WHERE id = ${order.promo_code_id}::uuid AND used_count < max_uses`) === 1;
  }
  if (!ok) {
    await refundUnfulfilled(tx, effects, order.id, ev, payment, 'unfulfilled', true);
    await closeSlotForOrder(tx, order.id, false);
    return 'refunded';
  }

  // ---- issue tickets ----
  const seatIds = items.map((i) => i.event_seat_id);
  await tx.$executeRaw`
    UPDATE event_seats SET state = 'sold', hold_order_id = NULL, hold_expires_at = NULL, reserved_for_waitlist = false
     WHERE id = ANY(${seatIds}::bigint[])`;
  for (const item of items) {
    await tx.$executeRaw`
      INSERT INTO tickets (order_id, event_id, event_seat_id, owner_id, nonce, paid_price, fee)
      VALUES (${order.id}::uuid, ${order.event_id}::uuid, ${item.event_seat_id}, ${order.user_id}::uuid, ${newNonce()},
              ${item.price - item.discount}, ${item.fee})`;
  }
  await tx.$executeRaw`
    UPDATE orders SET status = 'paid', paid_amount = ${payment.amount}, paid_at = now(), closed_at = now(), updated_at = now()
     WHERE id = ${order.id}::uuid`;
  await tx.$executeRaw`UPDATE events SET sold_count = sold_count + ${items.length} WHERE id = ${order.event_id}::uuid`;
  const ticketPart = items.reduce((s, i) => s + i.price - i.discount, 0);
  const feePart = items.reduce((s, i) => s + i.fee, 0);
  await postLedger(tx, {
    kind: 'payment_captured',
    idempotencyKey: `payment_captured:${paymentId}`,
    orderId: order.id,
    eventId: ev.id,
    organizerId: ev.organizer_id,
    lines: [
      { account: ACCOUNTS.providerCash, amount: payment.amount },
      { account: ACCOUNTS.organizerPayable(ev.organizer_id), amount: -ticketPart },
      { account: ACCOUNTS.serviceFees, amount: -feePart },
    ],
  });
  await closeSlotForOrder(tx, order.id, true);
  if (order.waitlist_entry_id) {
    await tx.$executeRaw`UPDATE waitlist_entries SET status = 'converted' WHERE id = ${order.waitlist_entry_id}`;
    effects.job({ queue: QUEUES.waitlist, name: 'waitlist-next', data: { eventId: ev.id }, jobId: jobIds.waitlistNext(ev.id) });
  }
  await addHistory(tx, order.id, 'tickets_issued', buyer, { count: items.length });
  await syncSoldOut(tx, ev.id);
  await enqueueEmail(tx, effects, {
    dedupKey: `tickets:${order.id}`,
    to: await userEmail(tx, order.user_id),
    subject: `Your tickets: ${ev.title}`,
    template: 'tickets',
    payload: { orderId: order.id },
  });
  effects.seats(await recordSeatChange(tx, ev.id, seatIds));
  effects.emit(rooms.user(order.user_id), WS.order, { orderId: order.id, status: 'paid' });
  void d;
  return 'issued';
}

/** Money came in but no tickets can be issued: record it and refund 100% automatically. */
async function refundUnfulfilled(
  tx: Tx,
  effects: Effects,
  orderId: string,
  ev: EventInfo,
  payment: PaymentRow,
  reason: 'unfulfilled' | 'duplicate_payment',
  closeOrder: boolean,
): Promise<void> {
  const refundId = randomUUID();
  await postLedger(tx, {
    kind: 'payment_unfulfilled',
    idempotencyKey: `payment_unfulfilled:${payment.id}`,
    orderId,
    eventId: ev.id,
    organizerId: ev.organizer_id,
    lines: [
      { account: ACCOUNTS.providerCash, amount: payment.amount },
      { account: ACCOUNTS.refundsPayable, amount: -payment.amount },
    ],
  });
  const inserted = await tx.$executeRaw`
    INSERT INTO refunds (id, order_id, payment_id, event_id, amount, ticket_part, fee_part, reason, note)
    VALUES (${refundId}::uuid, ${orderId}::uuid, ${payment.id}::uuid, ${ev.id}::uuid, ${payment.amount}, ${payment.amount}, 0,
            ${reason}::"RefundReason", 'automatic full refund')
    ON CONFLICT DO NOTHING`;
  if (inserted === 0) return;
  if (closeOrder) {
    // the order was never fulfilled: it ends as refunded (paid = refunded = amount)
    const freed = await tx.$queryRaw<{ id: bigint }[]>`
      UPDATE event_seats SET hold_order_id = NULL, hold_expires_at = NULL WHERE hold_order_id = ${orderId}::uuid RETURNING id`;
    await tx.$executeRaw`
      UPDATE orders SET status = 'refunded', paid_amount = ${payment.amount}, refunded_amount = ${payment.amount},
             closed_at = now(), updated_at = now()
       WHERE id = ${orderId}::uuid`;
    effects.seats(await recordSeatChange(tx, ev.id, freed.map((f) => f.id)));
  }
  await addHistory(tx, orderId, 'refund_requested', SYSTEM, { refundId, amount: payment.amount, reason });
  const order = (await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM orders WHERE id = ${orderId}::uuid`)[0]!;
  await enqueueEmail(tx, effects, {
    dedupKey: `payment_returned:${payment.id}`,
    to: await userEmail(tx, order.user_id),
    subject: `Payment returned: ${ev.title}`,
    template: 'payment_returned',
    payload: { orderId, amount: payment.amount, reason },
  });
  effects.job({ queue: QUEUES.refunds, name: 'refund-send', data: { refundId }, jobId: jobIds.refund(refundId) });
  effects.emit(rooms.user(order.user_id), WS.order, { orderId, status: 'refunded' });
}

/** "payment failed": only a pending payment can fail; a late/out-of-order failure after success is ignored. */
export async function processPaymentFailed(tx: Tx, effects: Effects, paymentId: string): Promise<'failed' | 'noop'> {
  const rows = await tx.$queryRaw<{ order_id: string }[]>`
    UPDATE payments SET status = 'failed', updated_at = now()
     WHERE id = ${paymentId}::uuid AND status = 'pending' AND processed_at IS NULL
     RETURNING order_id`;
  const row = rows[0];
  if (!row) return 'noop';
  await addHistory(tx, row.order_id, 'payment_failed', SYSTEM, { paymentId });
  const order = (await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM orders WHERE id = ${row.order_id}::uuid`)[0];
  if (order) effects.emit(rooms.user(order.user_id), WS.order, { orderId: row.order_id, status: 'payment_failed' });
  return 'failed';
}
