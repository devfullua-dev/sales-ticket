import type { RuleDurations } from '@tickets/shared';
import { rooms, WS } from '@tickets/shared';
import { advisoryXactLock, type Tx } from './db';
import { AppError, conflict, notFound } from './errors';
import { Effects, QUEUES, jobIds } from './effects';
import { expireOrder } from './orders';
import { addHistory, enqueueEmail, SYSTEM } from './outbox';
import { hasFreeSeat, recordSeatChange } from './seats';

/**
 * Waitlist for sold-out events.
 *  - a released seat is flagged `reserved_for_waitlist` → it cannot be held by anybody else;
 *  - one live offer per event (partial unique index); the offer is a holding order on that seat
 *    with a 30-minute expiry, so the seat is not sellable while the offer lives;
 *  - an expired offer goes to the next person; with nobody left, reserved seats return to sale.
 */
export async function joinWaitlist(tx: Tx, eventId: string, userId: string): Promise<{ position: number }> {
  const ev = (await tx.$queryRaw<{ status: string }[]>`SELECT status::text FROM events WHERE id = ${eventId}::uuid`)[0];
  if (!ev) throw notFound('Event');
  if (!['on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) throw conflict('EVENT_NOT_ON_SALE', 'Event is not on sale');
  if (await hasFreeSeat(tx, eventId)) throw conflict('WAITLIST_NOT_SOLD_OUT', 'Tickets are still available');
  const inserted = await tx.$executeRaw`
    INSERT INTO waitlist_entries (event_id, user_id) VALUES (${eventId}::uuid, ${userId}::uuid) ON CONFLICT DO NOTHING`;
  if (inserted === 0) throw conflict('WAITLIST_ALREADY_JOINED', 'You are already on the waitlist');
  return waitlistPosition(tx, eventId, userId).then((p) => ({ position: p ?? 1 }));
}

export async function waitlistPosition(tx: Tx, eventId: string, userId: string): Promise<number | null> {
  const me = (
    await tx.$queryRaw<{ id: bigint; status: string }[]>`
      SELECT id, status::text FROM waitlist_entries
       WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid AND status IN ('waiting', 'offered')`
  )[0];
  if (!me) return null;
  if (me.status === 'offered') return 0;
  const ahead = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM waitlist_entries WHERE event_id = ${eventId}::uuid AND status = 'waiting' AND id < ${me.id}`;
  return Number(ahead[0]?.n ?? 0) + 1;
}

export async function leaveWaitlist(tx: Tx, eventId: string, userId: string): Promise<void> {
  const n = await tx.$executeRaw`
    UPDATE waitlist_entries SET status = 'left' WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid AND status = 'waiting'`;
  if (n === 0) throw new AppError('NOT_FOUND', 404, 'No active waitlist entry');
}

/** Expires a stale offer (if any) and makes the next one. Safe to call any number of times. */
export async function advanceWaitlist(tx: Tx, effects: Effects, eventId: string, d: RuleDurations): Promise<void> {
  await advisoryXactLock(tx, `waitlist:${eventId}`);
  const live = (
    await tx.$queryRaw<{ id: bigint; order_id: string | null; expired: boolean }[]>`
      SELECT id, order_id, offer_expires_at <= now() AS expired FROM waitlist_entries
       WHERE event_id = ${eventId}::uuid AND status = 'offered' FOR UPDATE`
  )[0];
  if (live && !live.expired) return; // one offer at a time
  if (live) {
    if (live.order_id) await expireOrder(tx, effects, live.order_id, SYSTEM, d);
    await tx.$executeRaw`UPDATE waitlist_entries SET status = 'expired' WHERE id = ${live.id} AND status = 'offered'`;
  }

  const ev = (
    await tx.$queryRaw<{ status: string; title: string }[]>`SELECT status::text, title FROM events WHERE id = ${eventId}::uuid`
  )[0];
  const sellable = ev && ['on_sale', 'sold_out', 'rescheduled'].includes(ev.status);

  for (;;) {
    const seat = (
      await tx.$queryRaw<{ id: bigint; price: number }[]>`
        SELECT id, price FROM event_seats
         WHERE event_id = ${eventId}::uuid AND reserved_for_waitlist AND state = 'free'
           AND (hold_order_id IS NULL OR hold_expires_at <= now())
         ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`
    )[0];
    if (!seat) return;
    const next = sellable
      ? (
          await tx.$queryRaw<{ id: bigint; user_id: string; email: string }[]>`
            SELECT w.id, w.user_id, u.email FROM waitlist_entries w JOIN users u ON u.id = w.user_id
             WHERE w.event_id = ${eventId}::uuid AND w.status = 'waiting' ORDER BY w.id LIMIT 1 FOR UPDATE OF w`
        )[0]
      : undefined;
    if (!next) {
      // nobody waits any more → reserved seats go back to open sale
      const released = await tx.$queryRaw<{ id: bigint }[]>`
        UPDATE event_seats SET reserved_for_waitlist = false
         WHERE event_id = ${eventId}::uuid AND reserved_for_waitlist RETURNING id`;
      await tx.$executeRaw`UPDATE events SET status = 'on_sale' WHERE id = ${eventId}::uuid AND status = 'sold_out'`;
      effects.seats(await recordSeatChange(tx, eventId, released.map((r) => r.id)));
      return;
    }
    const busy = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM orders WHERE user_id = ${next.user_id}::uuid AND event_id = ${eventId}::uuid AND status = 'holding'`;
    if (busy.length > 0) {
      // already in the middle of their own purchase for this event → skip (documented decision)
      await tx.$executeRaw`UPDATE waitlist_entries SET status = 'left' WHERE id = ${next.id}`;
      continue;
    }
    const order = (
      await tx.$queryRaw<{ id: string; hold_expires_at: Date }[]>`
        INSERT INTO orders (user_id, event_id, status, hold_expires_at, waitlist_entry_id)
        VALUES (${next.user_id}::uuid, ${eventId}::uuid, 'holding', now() + make_interval(secs => ${d.waitlistOfferTtlSeconds}), ${next.id})
        RETURNING id, hold_expires_at`
    )[0]!;
    await tx.$executeRaw`
      UPDATE event_seats SET hold_order_id = ${order.id}::uuid, hold_expires_at = ${order.hold_expires_at} WHERE id = ${seat.id}`;
    await tx.$executeRaw`INSERT INTO order_items (order_id, event_seat_id, price) VALUES (${order.id}::uuid, ${seat.id}, ${seat.price})`;
    await tx.$executeRaw`
      UPDATE waitlist_entries SET status = 'offered', offered_at = now(), offer_expires_at = ${order.hold_expires_at},
             order_id = ${order.id}::uuid
       WHERE id = ${next.id}`;
    await addHistory(tx, order.id, 'waitlist_offer', SYSTEM, { seatId: Number(seat.id), expiresAt: order.hold_expires_at });
    await enqueueEmail(tx, effects, {
      dedupKey: `waitlist_offer:${next.id}:${order.id}`,
      to: next.email,
      subject: `A ticket is available: ${ev!.title}`,
      template: 'waitlist_offer',
      payload: { orderId: order.id, eventId, expiresAt: order.hold_expires_at.toISOString() },
    });
    effects.job({
      queue: QUEUES.waitlist,
      name: 'waitlist-offer-expiry',
      data: { eventId, entryId: next.id.toString() },
      jobId: jobIds.waitlistOffer(next.id),
      runAt: order.hold_expires_at,
    });
    effects.emit(rooms.user(next.user_id), WS.notification, { kind: 'waitlist_offer', orderId: order.id, eventId });
    effects.seats(await recordSeatChange(tx, eventId, [seat.id]));
    return;
  }
}
