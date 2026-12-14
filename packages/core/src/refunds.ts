import { randomUUID } from 'node:crypto';
import type { RefundQuote, RuleDurations } from '@tickets/shared';
import { quoteRefund, rooms, WS } from '@tickets/shared';
import type { Tx } from './db';
import { AppError, conflict, forbidden, notFound } from './errors';
import { Effects, QUEUES, jobIds } from './effects';
import { ACCOUNTS, postLedger } from './ledger';
import { addHistory, enqueueEmail, SYSTEM, type Actor } from './outbox';
import { lockOrder } from './orders';
import { recordSeatChange, releaseSeatsToSale, syncSoldOut } from './seats';

type TicketRow = {
  id: bigint;
  order_id: string;
  event_id: string;
  event_seat_id: bigint;
  owner_id: string;
  status: string;
  paid_price: number;
  fee: number;
  checked_in_at: Date | null;
};
type EventRow = { id: string; organizer_id: string; title: string; status: string; starts_at: Date; rescheduled_at: Date | null; now: Date };

async function loadEvent(tx: Tx, eventId: string): Promise<EventRow> {
  const ev = (
    await tx.$queryRaw<EventRow[]>`
      SELECT id, organizer_id, title, status::text, starts_at, rescheduled_at, now() AS now FROM events WHERE id = ${eventId}::uuid`
  )[0];
  if (!ev) throw notFound('Event');
  return ev;
}

export async function quoteTicketRefund(tx: Tx, userId: string, ticketId: bigint, d: RuleDurations): Promise<RefundQuote> {
  const t = (await tx.$queryRaw<TicketRow[]>`SELECT * FROM tickets WHERE id = ${ticketId}`)[0];
  if (!t) throw notFound('Ticket');
  if (t.owner_id !== userId) throw forbidden();
  const ev = await loadEvent(tx, t.event_id);
  return quoteRefund({
    paidPrice: t.paid_price,
    fee: t.fee,
    eventStatus: ev.status as never,
    eventStartsAt: ev.starts_at,
    rescheduledAt: ev.rescheduled_at,
    now: ev.now,
    daySeconds: d.daySeconds,
  });
}

async function paymentOf(tx: Tx, orderId: string): Promise<string> {
  const p = (
    await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM payments WHERE order_id = ${orderId}::uuid AND status = 'succeeded' ORDER BY processed_at LIMIT 1`
  )[0];
  if (!p) throw new AppError('REFUND_NOT_ALLOWED', 409, 'Order has no captured payment');
  return p.id;
}

function statusAfterRefund(paid: number, refunded: number): 'partially_refunded' | 'refunded' {
  return refunded >= paid ? 'refunded' : 'partially_refunded';
}

/**
 * Creates an approved refund: money moves from organizer payable / fees to "refunds payable".
 * The order row is locked and `refunded_amount <= paid_amount` is a CHECK constraint, so parallel
 * refund requests can never return more than was paid.
 */
async function approveRefund(
  tx: Tx,
  effects: Effects,
  args: {
    orderId: string;
    ev: EventRow;
    ticketPart: number;
    feePart: number;
    reason: 'customer' | 'event_cancelled' | 'manual';
    note?: string | null;
    actor: Actor;
    ticketIds?: bigint[];
  },
): Promise<string | null> {
  const order = await lockOrder(tx, args.orderId);
  const amount = args.ticketPart + args.feePart;
  if (amount <= 0) return null;
  if (order.refunded_amount + amount > order.paid_amount) {
    throw new AppError('REFUND_EXCEEDS_PAID', 409, 'Refund would exceed the amount paid', {
      paid: order.paid_amount,
      refunded: order.refunded_amount,
    });
  }
  const paymentId = await paymentOf(tx, args.orderId);
  const refundId = randomUUID();
  const inserted = await tx.$executeRaw`
    INSERT INTO refunds (id, order_id, payment_id, event_id, amount, ticket_part, fee_part, reason, note, created_by_id)
    VALUES (${refundId}::uuid, ${args.orderId}::uuid, ${paymentId}::uuid, ${args.ev.id}::uuid, ${amount}, ${args.ticketPart},
            ${args.feePart}, ${args.reason}::"RefundReason", ${args.note ?? null}, ${args.actor.id}::uuid)
    ON CONFLICT DO NOTHING`;
  if (inserted === 0) return null; // e.g. the cancellation refund for this order already exists
  const refunded = order.refunded_amount + amount;
  await tx.$executeRaw`
    UPDATE orders SET refunded_amount = ${refunded}, status = ${statusAfterRefund(order.paid_amount, refunded)}::"OrderStatus",
           updated_at = now()
     WHERE id = ${args.orderId}::uuid`;
  await postLedger(tx, {
    kind: 'refund_approved',
    idempotencyKey: `refund_approved:${refundId}`,
    orderId: args.orderId,
    refundId,
    eventId: args.ev.id,
    organizerId: args.ev.organizer_id,
    lines: [
      { account: ACCOUNTS.organizerPayable(args.ev.organizer_id), amount: args.ticketPart },
      { account: ACCOUNTS.serviceFees, amount: args.feePart },
      { account: ACCOUNTS.refundsPayable, amount: -amount },
    ],
  });
  if (args.ticketIds && args.ticketIds.length > 0) {
    await tx.$executeRaw`UPDATE tickets SET refund_id = ${refundId}::uuid WHERE id = ANY(${args.ticketIds}::bigint[])`;
  }
  await addHistory(tx, args.orderId, 'refund_requested', args.actor, { refundId, amount, reason: args.reason, note: args.note ?? null });
  effects.job({ queue: QUEUES.refunds, name: 'refund-send', data: { refundId }, jobId: jobIds.refund(refundId) });
  const buyer = (await tx.$queryRaw<{ email: string; id: string }[]>`
    SELECT u.email, u.id FROM users u JOIN orders o ON o.user_id = u.id WHERE o.id = ${args.orderId}::uuid`)[0]!;
  await enqueueEmail(tx, effects, {
    dedupKey: `refund:${refundId}`,
    to: buyer.email,
    subject: `Refund: ${args.ev.title}`,
    template: 'refund',
    payload: { orderId: args.orderId, amount, reason: args.reason },
  });
  effects.emit(rooms.user(buyer.id), WS.order, { orderId: args.orderId });
  return refundId;
}

/** Puts sold seats back on sale (or reserves them for the waitlist) after tickets stop being valid. */
async function returnSeats(tx: Tx, effects: Effects, eventId: string, seatIds: bigint[]): Promise<void> {
  if (seatIds.length === 0) return;
  const { reservedForWaitlist } = await releaseSeatsToSale(tx, eventId, seatIds);
  await tx.$executeRaw`UPDATE events SET sold_count = greatest(0, sold_count - ${seatIds.length}) WHERE id = ${eventId}::uuid`;
  await syncSoldOut(tx, eventId);
  effects.seats(await recordSeatChange(tx, eventId, seatIds));
  if (reservedForWaitlist) {
    effects.job({ queue: QUEUES.waitlist, name: 'waitlist-next', data: { eventId }, jobId: jobIds.waitlistNext(eventId) });
  }
}

/** Buyer returns one ticket under the refund rules. */
export async function refundTicket(tx: Tx, effects: Effects, userId: string, ticketId: bigint, d: RuleDurations): Promise<{ refundId: string; amount: number }> {
  const t = (await tx.$queryRaw<TicketRow[]>`SELECT * FROM tickets WHERE id = ${ticketId} FOR UPDATE`)[0];
  if (!t) throw notFound('Ticket');
  if (t.owner_id !== userId) throw forbidden();
  const order = (await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM orders WHERE id = ${t.order_id}::uuid`)[0]!;
  if (order.user_id !== userId) {
    throw new AppError('REFUND_NOT_ALLOWED', 409, 'A received (transferred) ticket can only be refunded by the buyer');
  }
  if (t.status !== 'valid' || t.checked_in_at) throw conflict('TICKET_NOT_VALID', 'Ticket is not valid');
  const ev = await loadEvent(tx, t.event_id);
  const quote = quoteRefund({
    paidPrice: t.paid_price,
    fee: t.fee,
    eventStatus: ev.status as never,
    eventStartsAt: ev.starts_at,
    rescheduledAt: ev.rescheduled_at,
    now: ev.now,
    daySeconds: d.daySeconds,
  });
  if (!quote.allowed) throw new AppError('REFUND_NOT_ALLOWED', 409, `Refund not allowed: ${quote.reason}`, { reason: quote.reason });
  await tx.$executeRaw`UPDATE tickets SET status = 'refunded', updated_at = now() WHERE id = ${ticketId}`;
  const refundId = await approveRefund(tx, effects, {
    orderId: t.order_id,
    ev,
    ticketPart: quote.ticketPart,
    feePart: quote.feePart,
    reason: 'customer',
    note: quote.policy,
    actor: { id: userId, role: 'buyer' },
    ticketIds: [ticketId],
  });
  await addHistory(tx, t.order_id, 'ticket_refunded', { id: userId, role: 'buyer' }, { policy: quote.policy }, ticketId);
  await returnSeats(tx, effects, ev.id, [t.event_seat_id]);
  return { refundId: refundId!, amount: quote.amount };
}

/**
 * Finance: manual refund with a reason. Without an amount it refunds everything left and cancels the
 * valid tickets; with an amount it is a goodwill refund taken from the organizer's share.
 */
export async function manualRefund(
  tx: Tx,
  effects: Effects,
  financeUserId: string,
  orderId: string,
  input: { amount?: number; reason: string },
): Promise<{ refundId: string; amount: number }> {
  const order = await lockOrder(tx, orderId);
  if (!['paid', 'partially_refunded'].includes(order.status)) throw conflict('REFUND_NOT_ALLOWED', `Order is ${order.status}`);
  const ev = await loadEvent(tx, order.event_id);
  if (ev.status === 'paid_out') throw conflict('REFUND_NOT_ALLOWED', 'Event has already been paid out');
  const remaining = order.paid_amount - order.refunded_amount;
  const amount = input.amount ?? remaining;
  if (amount <= 0) throw conflict('REFUND_NOT_ALLOWED', 'Nothing left to refund');
  if (amount > remaining) {
    throw new AppError('REFUND_EXCEEDS_PAID', 409, 'Refund would exceed the amount paid', { remaining });
  }
  let ticketIds: bigint[] = [];
  let seatIds: bigint[] = [];
  let feePart = 0;
  if (input.amount === undefined) {
    const valid = await tx.$queryRaw<{ id: bigint; event_seat_id: bigint; fee: number }[]>`
      SELECT id, event_seat_id, fee FROM tickets WHERE order_id = ${orderId}::uuid AND status = 'valid' FOR UPDATE`;
    ticketIds = valid.map((v) => v.id);
    seatIds = valid.map((v) => v.event_seat_id);
    feePart = Math.min(amount, valid.reduce((s, v) => s + v.fee, 0));
    await tx.$executeRaw`UPDATE tickets SET status = 'refunded', updated_at = now() WHERE id = ANY(${ticketIds}::bigint[])`;
  }
  const actor: Actor = { id: financeUserId, role: 'finance' };
  const refundId = await approveRefund(tx, effects, {
    orderId,
    ev,
    ticketPart: amount - feePart,
    feePart,
    reason: 'manual',
    note: input.reason,
    actor,
    ticketIds,
  });
  await returnSeats(tx, effects, ev.id, seatIds);
  return { refundId: refundId!, amount };
}

/** Event cancelled: refunds everything left on one order (100% incl. fee). Idempotent per order. */
export async function refundOrderForCancellation(tx: Tx, effects: Effects, orderId: string): Promise<boolean> {
  const order = await lockOrder(tx, orderId);
  if (!['paid', 'partially_refunded'].includes(order.status)) return false;
  const remaining = order.paid_amount - order.refunded_amount;
  if (remaining <= 0) return false;
  const exists = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM refunds WHERE order_id = ${orderId}::uuid AND reason = 'event_cancelled'`;
  if (exists.length > 0) return false;
  const ev = await loadEvent(tx, order.event_id);
  // Only tickets that are still valid are returned — each one in full, price and service fee.
  // Money already returned for other tickets stays as it was: a ticket refunded earlier by the
  // buyer kept its fee, so `paid − refunded` would overpay that fee (out of the organizer's account).
  const valid = await tx.$queryRaw<{ id: bigint; paid_price: number; fee: number }[]>`
    SELECT id, paid_price, fee FROM tickets WHERE order_id = ${orderId}::uuid AND status = 'valid' FOR UPDATE`;
  if (valid.length === 0) return false;
  const fees = valid.reduce((s, v) => s + v.fee, 0);
  const prices = valid.reduce((s, v) => s + v.paid_price, 0);
  // never more than is left on the order (a finance partial refund may already have returned part of it)
  const total = Math.min(remaining, prices + fees);
  const feePart = Math.min(fees, total);
  await tx.$executeRaw`UPDATE tickets SET status = 'cancelled', updated_at = now() WHERE order_id = ${orderId}::uuid AND status = 'valid'`;
  const refundId = await approveRefund(tx, effects, {
    orderId,
    ev,
    ticketPart: total - feePart,
    feePart,
    reason: 'event_cancelled',
    note: 'event cancelled',
    actor: SYSTEM,
    ticketIds: valid.map((v) => v.id),
  });
  return refundId !== null;
}

/**
 * Provider refused the refund (refund.failed, or reconciliation saw `failed`). No money moved, so
 * the ledger stays as is: the amount is still owed to the buyer in `refunds_payable`. The refund
 * becomes `failed`, is listed for finance, and is sent again only by an explicit retry (new round).
 * Only the round that is current can fail — a stale notice of an earlier round changes nothing.
 */
export async function failRefund(
  tx: Tx,
  effects: Effects,
  refundId: string,
  round: number,
  providerRefundId: string | null,
  reason: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ order_id: string; amount: number }[]>`
    UPDATE refunds SET status = 'failed', failed_at = now(), updated_at = now(), last_error = ${reason.slice(0, 500)},
           provider_refund_id = coalesce(provider_refund_id, ${providerRefundId})
     WHERE id = ${refundId}::uuid AND status = 'pending' AND provider_round = ${round}
     RETURNING order_id, amount`;
  const r = rows[0];
  if (!r) return false;
  await addHistory(tx, r.order_id, 'refund_failed', SYSTEM, { refundId, amount: r.amount, reason });
  const buyer = (await tx.$queryRaw<{ id: string }[]>`SELECT user_id AS id FROM orders WHERE id = ${r.order_id}::uuid`)[0];
  if (buyer) effects.emit(rooms.user(buyer.id), WS.order, { orderId: r.order_id });
  return true;
}

/** Provider confirmed the refund: money leaves our provider balance. Exactly once per refund. */
export async function settleRefund(tx: Tx, effects: Effects, refundId: string, providerRefundId: string | null): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string; order_id: string; event_id: string; amount: number; reason: string }[]>`
    UPDATE refunds SET status = 'succeeded', completed_at = now(), updated_at = now(),
           provider_refund_id = coalesce(provider_refund_id, ${providerRefundId})
     WHERE id = ${refundId}::uuid AND status = 'pending'
     RETURNING id, order_id, event_id, amount, reason::text`;
  const r = rows[0];
  if (!r) return false;
  const ev = (await tx.$queryRaw<{ organizer_id: string }[]>`SELECT organizer_id FROM events WHERE id = ${r.event_id}::uuid`)[0]!;
  await postLedger(tx, {
    kind: 'refund_settled',
    idempotencyKey: `refund_settled:${refundId}`,
    orderId: r.order_id,
    refundId,
    eventId: r.event_id,
    organizerId: ev.organizer_id,
    lines: [
      { account: ACCOUNTS.refundsPayable, amount: r.amount },
      { account: ACCOUNTS.providerCash, amount: -r.amount },
    ],
  });
  await addHistory(tx, r.order_id, 'refund_completed', SYSTEM, { refundId, amount: r.amount });
  if (r.reason === 'event_cancelled') {
    const c = (
      await tx.$queryRaw<{ total_orders: number; refunded_count: number; status: string }[]>`
        UPDATE cancellations SET refunded_count = refunded_count + 1, heartbeat_at = now(),
               status = CASE WHEN refunded_count + 1 >= total_orders THEN 'completed'::"CancellationStatus" ELSE status END,
               completed_at = CASE WHEN refunded_count + 1 >= total_orders THEN now() ELSE completed_at END
         WHERE event_id = ${r.event_id}::uuid
         RETURNING total_orders, refunded_count, status::text`
    )[0];
    if (c) {
      effects.emit(rooms.eventAdmin(r.event_id), WS.cancelProgress, {
        eventId: r.event_id,
        total: c.total_orders,
        refunded: c.refunded_count,
        status: c.status,
      });
    }
  }
  return true;
}
