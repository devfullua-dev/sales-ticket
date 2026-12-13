import type { QueueUpdate, RuleDurations } from '@tickets/shared';
import { rooms, WS } from '@tickets/shared';
import { advisoryXactLock, type Tx } from './db';
import { AppError, notFound } from './errors';
import type { Effects } from './effects';

/**
 * Virtual waiting room. Postgres is the source of truth (entries ordered by bigserial id),
 * so the order survives a Redis FLUSHALL; Redis only fans out notifications.
 *
 *  - every buyer entering seat selection joins (one entry per account: UNIQUE(event_id, user_id));
 *  - while demand (active + waiting) ≤ threshold, everyone is admitted at once;
 *  - once demand exceeds the threshold the queue becomes "engaged" (sticky): at most
 *    `capacity` buyers hold an admission slot, new ones are admitted strictly by id;
 *  - an admitted buyer has `admitTtl` to place the first hold, then the slot lives as long as the hold;
 *  - admission runs under a per-event advisory lock, so two api copies cannot over-admit.
 */

type EventQueueRow = {
  id: string;
  status: string;
  sales_start_at: Date;
  queue_threshold: number;
  queue_capacity: number;
  queue_engaged: boolean;
  now: Date;
};

type EntryRow = {
  id: bigint;
  user_id: string;
  status: 'waiting' | 'admitted' | 'done' | 'expired';
  slot_expires_at: Date | null;
  order_id: string | null;
};

async function loadEvent(tx: Tx, eventId: string): Promise<EventQueueRow> {
  const rows = await tx.$queryRaw<EventQueueRow[]>`
    SELECT id, status::text, sales_start_at, queue_threshold, queue_capacity, queue_engaged, now() AS now
      FROM events WHERE id = ${eventId}::uuid`;
  const ev = rows[0];
  if (!ev) throw notFound('Event');
  return ev;
}

/** Admits buyers that may enter seat selection now. Returns the users whose state changed. */
export async function admitTick(tx: Tx, eventId: string, d: RuleDurations): Promise<string[]> {
  await advisoryXactLock(tx, `queue:${eventId}`);
  const ev = await loadEvent(tx, eventId);
  const changed: string[] = [];

  // Slots whose time passed: no hold within admitTtl → expired; hold ended → done.
  const released = await tx.$queryRaw<{ user_id: string }[]>`
    UPDATE queue_entries
       SET status = CASE WHEN order_id IS NULL THEN 'expired'::"QueueStatus" ELSE 'done'::"QueueStatus" END
     WHERE event_id = ${eventId}::uuid AND status = 'admitted' AND slot_expires_at <= now()
     RETURNING user_id`;
  changed.push(...released.map((r) => r.user_id));

  const counts = await tx.$queryRaw<{ active: bigint; waiting: bigint }[]>`
    SELECT count(*) FILTER (WHERE status = 'admitted') AS active,
           count(*) FILTER (WHERE status = 'waiting')  AS waiting
      FROM queue_entries WHERE event_id = ${eventId}::uuid AND status IN ('admitted', 'waiting')`;
  const active = Number(counts[0]?.active ?? 0);
  const waiting = Number(counts[0]?.waiting ?? 0);

  let engaged = ev.queue_engaged;
  if (!engaged && active + waiting > ev.queue_threshold) {
    engaged = true;
    await tx.$executeRaw`UPDATE events SET queue_engaged = true WHERE id = ${eventId}::uuid`;
  }

  const salesOpen = ['on_sale', 'sold_out', 'rescheduled'].includes(ev.status) && ev.sales_start_at <= ev.now;
  if (!salesOpen || waiting === 0) return changed;

  const room = engaged ? Math.max(0, ev.queue_capacity - active) : waiting;
  if (room === 0) return changed;
  const admitted = await tx.$queryRaw<{ user_id: string }[]>`
    UPDATE queue_entries q
       SET status = 'admitted', admitted_at = now(),
           slot_expires_at = now() + make_interval(secs => ${d.queueAdmitTtlSeconds})
      FROM (SELECT id FROM queue_entries
             WHERE event_id = ${eventId}::uuid AND status = 'waiting'
             ORDER BY id LIMIT ${room}) pick
     WHERE q.id = pick.id
     RETURNING q.user_id`;
  changed.push(...admitted.map((r) => r.user_id));
  return changed;
}

export type QueueView = {
  status: 'waiting' | 'admitted' | 'done' | 'expired';
  position: number | null;
  etaSeconds: number | null;
  admittedUntil: Date | null;
  engaged: boolean;
  serverNow: Date;
};

export async function queueView(tx: Tx, eventId: string, userId: string, d: RuleDurations): Promise<QueueView | null> {
  const rows = await tx.$queryRaw<(EntryRow & { now: Date; engaged: boolean; capacity: number })[]>`
    SELECT q.id, q.user_id, q.status::text AS status, q.slot_expires_at, q.order_id, now() AS now,
           e.queue_engaged AS engaged, e.queue_capacity AS capacity
      FROM queue_entries q JOIN events e ON e.id = q.event_id
     WHERE q.event_id = ${eventId}::uuid AND q.user_id = ${userId}::uuid`;
  const entry = rows[0];
  if (!entry) return null;
  let position: number | null = null;
  let eta: number | null = null;
  if (entry.status === 'waiting') {
    const ahead = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM queue_entries
       WHERE event_id = ${eventId}::uuid AND status = 'waiting' AND id < ${entry.id}`;
    position = Number(ahead[0]?.n ?? 0) + 1;
    // A batch of `capacity` buyers moves through roughly every hold period.
    eta = Math.ceil(position / Math.max(1, entry.capacity)) * Math.min(d.holdTtlSeconds, d.queueAdmitTtlSeconds + 120);
  }
  return {
    status: entry.status,
    position,
    etaSeconds: eta,
    admittedUntil: entry.status === 'admitted' ? entry.slot_expires_at : null,
    engaged: entry.engaged,
    serverNow: entry.now,
  };
}

/** Join is idempotent: reloads and second tabs get the same entry and position. */
export async function joinQueue(tx: Tx, eventId: string, userId: string): Promise<void> {
  // same lock as admitTick: an entry's id is taken and committed while no admission runs,
  // so admission never skips over a lower id that was still in flight
  await advisoryXactLock(tx, `queue:${eventId}`);
  const ev = await loadEvent(tx, eventId);
  if (!['on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) {
    throw new AppError('EVENT_NOT_ON_SALE', 409, 'Event is not on sale');
  }
  await tx.$executeRaw`
    INSERT INTO queue_entries (event_id, user_id) VALUES (${eventId}::uuid, ${userId}::uuid)
    ON CONFLICT (event_id, user_id) DO NOTHING`;
  // A buyer whose earlier slot ended may queue again (at the end of the line).
  await tx.$executeRaw`
    UPDATE queue_entries
       SET status = 'waiting', admitted_at = NULL, slot_expires_at = NULL, order_id = NULL,
           id = nextval(pg_get_serial_sequence('queue_entries', 'id')), created_at = now()
     WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid AND status IN ('expired', 'done')
       AND NOT reached_payment`;
}

/**
 * When the queue is engaged, holding seats requires a live admission slot.
 * Returns true when the order comes through the queue (for the funnel report).
 */
export async function requireAdmission(tx: Tx, eventId: string, userId: string, engaged: boolean): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM queue_entries
     WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid
       AND status = 'admitted' AND slot_expires_at > now()
     FOR UPDATE`;
  if (rows.length > 0) return true;
  if (engaged) throw new AppError('QUEUE_NOT_ADMITTED', 403, 'Wait for your turn in the queue');
  return false;
}

/** The admission slot now lives as long as the hold. */
export async function bindSlotToOrder(tx: Tx, eventId: string, userId: string, orderId: string, holdExpiresAt: Date): Promise<void> {
  await tx.$executeRaw`
    UPDATE queue_entries SET order_id = ${orderId}::uuid, slot_expires_at = ${holdExpiresAt}
     WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid AND status = 'admitted'`;
}

export async function closeSlotForOrder(tx: Tx, orderId: string, paid: boolean): Promise<void> {
  await tx.$executeRaw`
    UPDATE queue_entries SET status = 'done', reached_payment = reached_payment OR ${paid}, slot_expires_at = now()
     WHERE order_id = ${orderId}::uuid AND status = 'admitted'`;
  if (paid) {
    await tx.$executeRaw`UPDATE queue_entries SET reached_payment = true WHERE order_id = ${orderId}::uuid`;
  }
}

export function queueUpdatePayload(eventId: string, v: QueueView): QueueUpdate {
  return {
    eventId,
    status: v.status,
    position: v.position,
    etaSeconds: v.etaSeconds,
    admittedUntil: v.admittedUntil ? v.admittedUntil.toISOString() : null,
    serverNow: v.serverNow.toISOString(),
  };
}

/** Pushes a fresh queue view to each user whose state changed (only to that user's room). */
export async function notifyQueueUsers(tx: Tx, effects: Effects, eventId: string, userIds: string[], d: RuleDurations): Promise<void> {
  for (const userId of userIds) {
    const view = await queueView(tx, eventId, userId, d);
    if (view) effects.emit(rooms.user(userId), WS.queue, queueUpdatePayload(eventId, view));
  }
}
