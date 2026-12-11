import type { SeatChange, SeatStatus } from '@tickets/shared';
import type { Tx } from './db';

/**
 * Display status of a seat, computed with the DB clock:
 * a hold whose time has passed is "free" immediately — no worker needed.
 */
export const SEAT_STATUS_SQL = `
  CASE
    WHEN s.state = 'blocked' THEN 'unavailable'
    WHEN s.state = 'sold' THEN 'sold'
    WHEN s.hold_order_id IS NOT NULL AND s.hold_expires_at > now() THEN 'held'
    WHEN s.reserved_for_waitlist THEN 'held'
    ELSE 'free'
  END`;

type SeatRow = { id: bigint; status: SeatStatus; hold_expires_at: Date | null };

/**
 * Appends a seat-change record (monotonic seq per event) inside the current transaction and
 * returns it for broadcasting after commit. Clients replay by seq after reconnecting.
 */
export async function recordSeatChange(tx: Tx, eventId: string, seatIds: (bigint | number)[]): Promise<SeatChange | null> {
  if (seatIds.length === 0) return null;
  const ids = seatIds.map((id) => BigInt(id));
  const rows = await tx.$queryRawUnsafe<SeatRow[]>(
    `SELECT s.id, ${SEAT_STATUS_SQL} AS status,
            CASE WHEN s.hold_order_id IS NOT NULL AND s.hold_expires_at > now() THEN s.hold_expires_at END AS hold_expires_at
       FROM event_seats s WHERE s.event_id = $1::uuid AND s.id = ANY($2::bigint[])`,
    eventId,
    ids,
  );
  const seats = rows.map((r) => ({
    id: Number(r.id),
    status: r.status,
    holdExpiresAt: r.hold_expires_at ? r.hold_expires_at.toISOString() : null,
  }));
  const inserted = await tx.$queryRaw<{ seq: bigint }[]>`
    INSERT INTO seat_changes (event_id, payload) VALUES (${eventId}::uuid, ${JSON.stringify(seats)}::jsonb) RETURNING seq`;
  return { seq: Number(inserted[0]!.seq), eventId, seats };
}

/** Whether the event has any seat that can be held right now. */
export async function hasFreeSeat(tx: Tx, eventId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM event_seats s
       WHERE s.event_id = ${eventId}::uuid AND s.state = 'free' AND NOT s.reserved_for_waitlist
         AND (s.hold_order_id IS NULL OR s.hold_expires_at <= now())
    ) AS ok`;
  return rows[0]?.ok ?? false;
}

/** Keeps on_sale ⇄ sold_out in sync after sales/releases. */
export async function syncSoldOut(tx: Tx, eventId: string): Promise<void> {
  const free = await hasFreeSeat(tx, eventId);
  if (free) {
    await tx.$executeRaw`UPDATE events SET status = 'on_sale', updated_at = now() WHERE id = ${eventId}::uuid AND status = 'sold_out'`;
  } else {
    await tx.$executeRaw`UPDATE events SET status = 'sold_out', updated_at = now() WHERE id = ${eventId}::uuid AND status = 'on_sale'`;
  }
}

/**
 * A seat stops being sold (refund, expired hold...). If people wait in the waitlist,
 * it is reserved for them instead of returning to open sale.
 */
export async function releaseSeatsToSale(tx: Tx, eventId: string, seatIds: bigint[]): Promise<{ reservedForWaitlist: boolean }> {
  if (seatIds.length === 0) return { reservedForWaitlist: false };
  const waiting = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM waitlist_entries WHERE event_id = ${eventId}::uuid AND status IN ('waiting', 'offered')`;
  const reserve = Number(waiting[0]?.n ?? 0) > 0;
  await tx.$executeRaw`
    UPDATE event_seats
       SET state = 'free', reserved_for_waitlist = ${reserve}
     WHERE id = ANY(${seatIds}::bigint[]) AND state <> 'blocked'`;
  return { reservedForWaitlist: reserve };
}
