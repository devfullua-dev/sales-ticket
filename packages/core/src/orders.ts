import type { HoldInput, RuleDurations } from '@tickets/shared';
import { RULES, SELLABLE_EVENT_STATUSES, rooms, WS } from '@tickets/shared';
import { advisoryXactLock, type Tx } from './db';
import { AppError, conflict, forbidden, notFound } from './errors';
import { Effects, QUEUES, jobIds } from './effects';
import { addHistory, SYSTEM, type Actor } from './outbox';
import { recordSeatChange } from './seats';
import { bindSlotToOrder, closeSlotForOrder, requireAdmission } from './queue';

type EventRow = {
  id: string;
  organizer_id: string;
  status: string;
  sales_start_at: Date;
  starts_at: Date;
  per_user_limit: number;
  queue_engaged: boolean;
  now: Date;
};

export type OrderRow = {
  id: string;
  user_id: string;
  event_id: string;
  status: 'holding' | 'awaiting_payment' | 'paid' | 'expired' | 'partially_refunded' | 'refunded';
  hold_expires_at: Date;
  promo_code_id: string | null;
  total: number;
  paid_amount: number;
  refunded_amount: number;
  waitlist_entry_id: bigint | null;
  now: Date;
};

export async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow> {
  const rows = await tx.$queryRaw<OrderRow[]>`
    SELECT id, user_id, event_id, status::text AS status, hold_expires_at, promo_code_id, total,
           paid_amount, refunded_amount, waitlist_entry_id, now() AS now
      FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
  const order = rows[0];
  if (!order) throw notFound('Order');
  return order;
}

/** Shared lock on the event: cancellation (exclusive lock) waits for in-flight sales and stops new ones. */
export async function lockEventForSale(tx: Tx, eventId: string): Promise<EventRow> {
  const rows = await tx.$queryRaw<EventRow[]>`
    SELECT id, organizer_id, status::text AS status, sales_start_at, starts_at, per_user_limit, queue_engaged, now() AS now
      FROM events WHERE id = ${eventId}::uuid FOR SHARE`;
  const ev = rows[0];
  if (!ev) throw notFound('Event');
  if (!SELLABLE_EVENT_STATUSES.includes(ev.status as never) || ev.starts_at <= ev.now) {
    throw conflict('EVENT_NOT_ON_SALE', 'Event is not on sale');
  }
  if (ev.sales_start_at > ev.now) {
    throw conflict('SALES_NOT_STARTED', 'Sales have not started yet', { salesStartAt: ev.sales_start_at.toISOString() });
  }
  return ev;
}

/** Number of places a buyer has for the event: live holds + valid tickets from all of their orders. */
export async function placesOfUser(tx: Tx, userId: string, eventId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT
      (SELECT count(*) FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.user_id = ${userId}::uuid AND o.event_id = ${eventId}::uuid
          AND o.status IN ('holding', 'awaiting_payment') AND o.hold_expires_at > now())
    + (SELECT count(*) FROM tickets t JOIN orders o ON o.id = t.order_id
        WHERE o.user_id = ${userId}::uuid AND t.event_id = ${eventId}::uuid AND t.status = 'valid')
      AS n`;
  // a transferred ticket keeps its order_id, so it still counts for the buyer ("all of his orders")
  return Number(rows[0]?.n ?? 0);
}

export type HoldResult = { orderId: string; holdExpiresAt: Date; seatIds: number[]; serverNow: Date; created: boolean };

/**
 * Holds seats (or dance-floor places) for a buyer, all-or-nothing.
 * Concurrency: seat rows are locked FOR UPDATE in id order and re-checked; holds that expired by
 * the DB clock count as free; per-buyer limit is serialised by an advisory lock on (user, event).
 */
export async function holdSeats(
  tx: Tx,
  effects: Effects,
  userId: string,
  eventId: string,
  input: HoldInput,
  d: RuleDurations,
): Promise<HoldResult> {
  const ev = await lockEventForSale(tx, eventId);
  const fromQueue = await requireAdmission(tx, eventId, userId, ev.queue_engaged);
  await advisoryXactLock(tx, `user-event:${userId}:${eventId}`);

  // the buyer's open order (one per event, enforced by a partial unique index)
  let order: OrderRow | undefined = (
    await tx.$queryRaw<OrderRow[]>`
      SELECT id, user_id, event_id, status::text AS status, hold_expires_at, promo_code_id, total,
             paid_amount, refunded_amount, waitlist_entry_id, now() AS now
        FROM orders WHERE user_id = ${userId}::uuid AND event_id = ${eventId}::uuid AND status = 'holding'
        FOR UPDATE`
  )[0];
  if (order && order.hold_expires_at <= order.now) {
    await expireOrder(tx, effects, order.id, SYSTEM, d);
    order = undefined;
  }
  if (order?.waitlist_entry_id) throw conflict('ORDER_NOT_MODIFIABLE', 'A waitlist offer cannot be changed');

  const requested = input.seatIds.length + (input.ga?.quantity ?? 0);
  const inOrder = order
    ? Number((await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM order_items WHERE order_id = ${order.id}::uuid`)[0]?.n ?? 0)
    : 0;
  if (inOrder + requested > RULES.maxSeatsPerOrder) {
    throw conflict('ORDER_SEAT_LIMIT', `An order can contain at most ${RULES.maxSeatsPerOrder} places`, { max: RULES.maxSeatsPerOrder });
  }
  const already = await placesOfUser(tx, userId, eventId);
  if (already + requested > ev.per_user_limit) {
    throw conflict('PER_USER_LIMIT', `Limit is ${ev.per_user_limit} tickets per person for this event`, {
      limit: ev.per_user_limit,
      already,
    });
  }

  // seated places: lock in id order, verify every one is free right now
  const seatIds = [...new Set(input.seatIds)].sort((a, b) => a - b).map((n) => BigInt(n));
  const picked: { id: bigint; price: number }[] = [];
  if (seatIds.length > 0) {
    const rows = await tx.$queryRaw<{ id: bigint; price: number; ok: boolean }[]>`
      SELECT id, price,
             (kind = 'seated' AND state = 'free' AND NOT reserved_for_waitlist
              AND (hold_order_id IS NULL OR hold_expires_at <= now())) AS ok
        FROM event_seats WHERE event_id = ${eventId}::uuid AND id = ANY(${seatIds}::bigint[])
       ORDER BY id FOR UPDATE`;
    const bad = seatIds.filter((id) => !rows.find((r) => r.id === id && r.ok));
    if (bad.length > 0) {
      throw conflict('SEATS_UNAVAILABLE', 'Some of the selected seats are no longer available', {
        seatIds: bad.map(Number),
      });
    }
    picked.push(...rows.map((r) => ({ id: r.id, price: r.price })));
  }
  if (input.ga) {
    const rows = await tx.$queryRaw<{ id: bigint; price: number }[]>`
      SELECT id, price FROM event_seats
       WHERE event_id = ${eventId}::uuid AND zone_key = ${input.ga.zoneKey} AND kind = 'ga' AND state = 'free'
         AND NOT reserved_for_waitlist AND (hold_order_id IS NULL OR hold_expires_at <= now())
       ORDER BY id LIMIT ${input.ga.quantity}
       FOR UPDATE SKIP LOCKED`;
    if (rows.length < input.ga.quantity) {
      throw conflict('GA_CAPACITY_EXCEEDED', 'Not enough places left on the dance floor', { available: rows.length });
    }
    picked.push(...rows);
  }

  let created = false;
  if (!order) {
    const rows = await tx.$queryRaw<OrderRow[]>`
      INSERT INTO orders (user_id, event_id, status, hold_expires_at, from_queue)
      VALUES (${userId}::uuid, ${eventId}::uuid, 'holding', now() + make_interval(secs => ${d.holdTtlSeconds}), ${fromQueue})
      RETURNING id, user_id, event_id, status::text AS status, hold_expires_at, promo_code_id, total,
                paid_amount, refunded_amount, waitlist_entry_id, now() AS now`;
    order = rows[0]!;
    created = true;
    await addHistory(tx, order.id, 'hold_started', { id: userId, role: 'buyer' }, { holdExpiresAt: order.hold_expires_at });
    effects.job({
      queue: QUEUES.orders,
      name: 'order-expiry',
      data: { orderId: order.id },
      jobId: jobIds.orderExpiry(order.id),
      runAt: order.hold_expires_at,
    });
  }
  const ids = picked.map((p) => p.id);
  // adding seats never extends the timer: seats get the order's original expiry
  await tx.$executeRaw`
    UPDATE event_seats SET hold_order_id = ${order.id}::uuid, hold_expires_at = ${order.hold_expires_at}
     WHERE id = ANY(${ids}::bigint[])`;
  for (const p of picked) {
    await tx.$executeRaw`
      INSERT INTO order_items (order_id, event_seat_id, price) VALUES (${order.id}::uuid, ${p.id}, ${p.price})
      ON CONFLICT (order_id, event_seat_id) DO NOTHING`;
  }
  await addHistory(tx, order.id, 'seats_held', { id: userId, role: 'buyer' }, { seatIds: ids.map(Number) });
  await bindSlotToOrder(tx, eventId, userId, order.id, order.hold_expires_at);
  effects.seats(await recordSeatChange(tx, eventId, ids));
  effects.emit(rooms.user(userId), WS.order, { orderId: order.id });
  return { orderId: order.id, holdExpiresAt: order.hold_expires_at, seatIds: ids.map(Number), serverNow: order.now, created };
}

/** Removes one place from a held order (timer keeps running). */
export async function removeSeat(tx: Tx, effects: Effects, userId: string, orderId: string, seatId: number): Promise<void> {
  const order = await lockOrder(tx, orderId);
  if (order.user_id !== userId) throw forbidden();
  if (order.status !== 'holding') throw conflict('ORDER_NOT_MODIFIABLE', 'Order can no longer be changed');
  if (order.hold_expires_at <= order.now) throw conflict('HOLD_EXPIRED', 'Hold has expired');
  if (order.waitlist_entry_id) throw conflict('ORDER_NOT_MODIFIABLE', 'A waitlist offer cannot be changed');
  const deleted = await tx.$executeRaw`
    DELETE FROM order_items WHERE order_id = ${orderId}::uuid AND event_seat_id = ${BigInt(seatId)}`;
  if (deleted === 0) throw new AppError('SEAT_NOT_IN_ORDER', 404, 'Seat is not in this order');
  await tx.$executeRaw`
    UPDATE event_seats SET hold_order_id = NULL, hold_expires_at = NULL
     WHERE id = ${BigInt(seatId)} AND hold_order_id = ${orderId}::uuid`;
  await addHistory(tx, orderId, 'seat_removed', { id: userId, role: 'buyer' }, { seatId });
  effects.seats(await recordSeatChange(tx, order.event_id, [seatId]));
}

/**
 * Expires an unpaid order whose hold time passed (by DB clock). Exactly-once: the status
 * transition is a conditional UPDATE. Frees seats still held by it and returns the promo use.
 */
export async function expireOrder(tx: Tx, effects: Effects, orderId: string, actor: Actor, _d: RuleDurations): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string; event_id: string; user_id: string; promo_code_id: string | null; waitlist_entry_id: bigint | null }[]>`
    UPDATE orders SET status = 'expired', closed_at = now(), updated_at = now()
     WHERE id = ${orderId}::uuid AND status IN ('holding', 'awaiting_payment') AND hold_expires_at <= now()
     RETURNING id, event_id, user_id, promo_code_id, waitlist_entry_id`;
  const order = rows[0];
  if (!order) return false;
  const freed = await tx.$queryRaw<{ id: bigint }[]>`
    UPDATE event_seats SET hold_order_id = NULL, hold_expires_at = NULL
     WHERE hold_order_id = ${orderId}::uuid RETURNING id`;
  if (order.promo_code_id) {
    // usage is returned only because the order was never paid
    await tx.$executeRaw`UPDATE promo_codes SET used_count = used_count - 1 WHERE id = ${order.promo_code_id}::uuid AND used_count > 0`;
  }
  await closeSlotForOrder(tx, orderId, false);
  if (order.waitlist_entry_id) {
    await tx.$executeRaw`
      UPDATE waitlist_entries SET status = 'expired' WHERE id = ${order.waitlist_entry_id} AND status = 'offered'`;
    effects.job({ queue: QUEUES.waitlist, name: 'waitlist-next', data: { eventId: order.event_id }, jobId: jobIds.waitlistNext(order.event_id) });
  }
  await addHistory(tx, orderId, 'expired', actor, { freedSeats: freed.length });
  effects.seats(await recordSeatChange(tx, order.event_id, freed.map((f) => f.id)));
  effects.emit(rooms.user(order.user_id), WS.order, { orderId });
  return true;
}

/**
 * Applies a promo code. Exactly `max_uses` concurrent applications succeed: the counter is a
 * conditional UPDATE guarded by a CHECK constraint. Uses of unpaid orders whose hold passed are
 * returned first (lazily, so it works even when the worker is down).
 */
export async function applyPromo(tx: Tx, effects: Effects, userId: string, orderId: string, code: string, d: RuleDurations) {
  const order = await lockOrder(tx, orderId);
  if (order.user_id !== userId) throw forbidden();
  if (order.status !== 'holding') throw conflict('ORDER_NOT_MODIFIABLE', 'Order can no longer be changed');
  if (order.hold_expires_at <= order.now) throw conflict('HOLD_EXPIRED', 'Hold has expired');
  if (order.promo_code_id) throw conflict('PROMO_ALREADY_APPLIED', 'A promo code is already applied');
  const promo = (
    await tx.$queryRaw<{ id: string; kind: string; value: number }[]>`
      SELECT id, kind::text, value FROM promo_codes WHERE event_id = ${order.event_id}::uuid AND code = ${code.toUpperCase()}`
  )[0];
  if (!promo) throw new AppError('PROMO_NOT_FOUND', 404, 'Promo code not found');

  const stale = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM orders
     WHERE promo_code_id = ${promo.id}::uuid AND status IN ('holding', 'awaiting_payment') AND hold_expires_at <= now()
     FOR UPDATE SKIP LOCKED`;
  for (const s of stale) await expireOrder(tx, effects, s.id, SYSTEM, d);

  const used = await tx.$executeRaw`
    UPDATE promo_codes SET used_count = used_count + 1 WHERE id = ${promo.id}::uuid AND used_count < max_uses`;
  if (used === 0) throw conflict('PROMO_EXHAUSTED', 'Promo code usage limit reached');
  await tx.$executeRaw`UPDATE orders SET promo_code_id = ${promo.id}::uuid, updated_at = now() WHERE id = ${orderId}::uuid`;
  await addHistory(tx, orderId, 'promo_applied', { id: userId, role: 'buyer' }, { code: code.toUpperCase() });
  return promo;
}
