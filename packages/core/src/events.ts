import type { CreateEventInput, RuleDurations, VenueLayoutInput } from '@tickets/shared';
import { expandLayout, layoutCapacity, payoutAmount, rooms, WS } from '@tickets/shared';
import { Prisma } from '@prisma/client';
import type { Tx } from './db';
import { AppError, conflict, forbidden, notFound } from './errors';
import { Effects, QUEUES, jobIds } from './effects';
import { ACCOUNTS, postLedger } from './ledger';
import { enqueueEmail } from './outbox';
import { recordSeatChange } from './seats';

export async function createVenue(tx: Tx, organizerId: string, layout: VenueLayoutInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO venues (organizer_id, name, city, width, height, layout, capacity)
    VALUES (${organizerId}::uuid, ${layout.name}, ${layout.city}, ${layout.width}, ${layout.height},
            ${JSON.stringify(layout)}::jsonb, ${layoutCapacity(layout)})
    RETURNING id`;
  return rows[0]!.id;
}

type EventRow = { id: string; organizer_id: string; status: string; title: string; starts_at: Date };

export async function ownEvent(tx: Tx, organizerId: string, eventId: string, lock: '' | 'FOR UPDATE' = ''): Promise<EventRow> {
  const rows = await tx.$queryRawUnsafe<EventRow[]>(
    `SELECT id, organizer_id, status::text, title, starts_at FROM events WHERE id = $1::uuid ${lock}`,
    eventId,
  );
  const ev = rows[0];
  if (!ev) throw notFound('Event');
  if (ev.organizer_id !== organizerId) throw forbidden('This event belongs to another organizer');
  return ev;
}

/** Creates a draft event and materialises its places from the venue layout (one bulk INSERT). */
export async function createEvent(tx: Tx, organizerId: string, input: CreateEventInput): Promise<string> {
  const venue = (
    await tx.$queryRaw<{ id: string; organizer_id: string; city: string; layout: VenueLayoutInput }[]>`
      SELECT id, organizer_id, city, layout FROM venues WHERE id = ${input.venueId}::uuid`
  )[0];
  if (!venue) throw notFound('Venue');
  if (venue.organizer_id !== organizerId) throw forbidden('This venue belongs to another organizer');
  const layout = venue.layout;
  const prices = new Map(input.zonePrices.map((z) => [z.zoneKey, z.price]));
  for (const zone of layout.zones) {
    if (!prices.has(zone.key)) {
      throw new AppError('VALIDATION_ERROR', 400, `Missing price for zone ${zone.key}`, { fields: { zonePrices: `missing ${zone.key}` } });
    }
  }
  const places = expandLayout(layout);
  const priceValues = [...prices.values()];
  const ev = (
    await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO events (organizer_id, venue_id, title, description, category, city, starts_at, sales_start_at,
                          per_user_limit, queue_threshold, queue_capacity, min_price, max_price, capacity)
      VALUES (${organizerId}::uuid, ${venue.id}::uuid, ${input.title}, ${input.description}, ${input.category}, ${venue.city},
              ${input.startsAt}, ${input.salesStartAt}, ${input.perUserLimit}, ${input.queueThreshold}, ${input.queueCapacity},
              ${Math.min(...priceValues)}, ${Math.max(...priceValues)}, ${places.length})
      RETURNING id`
  )[0]!;
  for (const zone of layout.zones) {
    const capacity = zone.kind === 'ga' ? (zone.capacity ?? 0) : zone.rows.reduce((s, r) => s + r.count - r.skip.length, 0);
    await tx.$executeRaw`
      INSERT INTO event_zones (event_id, key, name, kind, color, price, capacity, rect)
      VALUES (${ev.id}::uuid, ${zone.key}, ${zone.name}, ${zone.kind}::"ZoneKind", ${zone.color}, ${prices.get(zone.key)!},
              ${capacity}, ${zone.rect ? JSON.stringify(zone.rect) : null}::jsonb)`;
  }
  // bulk insert via unnest — 10 000 places in one statement
  await tx.$executeRaw`
    INSERT INTO event_seats (event_id, zone_key, kind, row_label, number, x, y, price)
    SELECT ${ev.id}::uuid, z, k::"ZoneKind", r, n, x, y, p
      FROM unnest(${places.map((p) => p.zoneKey)}::text[], ${places.map((p) => p.kind)}::text[],
                  ${places.map((p) => p.row)}::text[], ${places.map((p) => p.number)}::int[],
                  ${places.map((p) => p.x)}::int[], ${places.map((p) => p.y)}::int[],
                  ${places.map((p) => prices.get(p.zoneKey)!)}::int[]) AS t(z, k, r, n, x, y, p)`;
  return ev.id;
}

export async function publishEvent(tx: Tx, organizerId: string, eventId: string): Promise<void> {
  const ev = await ownEvent(tx, organizerId, eventId, 'FOR UPDATE');
  if (ev.status !== 'draft') throw conflict('EVENT_STATUS_CONFLICT', `Event is ${ev.status}`);
  await tx.$executeRaw`UPDATE events SET status = 'on_sale', updated_at = now() WHERE id = ${eventId}::uuid`;
}

/** Price tiers by selection: sets the price of the selected seats (only unsold seats change). */
export async function setSeatPrices(tx: Tx, effects: Effects, organizerId: string, eventId: string, seatIds: number[], price: number): Promise<number> {
  const ev = await ownEvent(tx, organizerId, eventId, 'FOR UPDATE');
  if (!['draft', 'on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) throw conflict('EVENT_STATUS_CONFLICT', `Event is ${ev.status}`);
  const ids = seatIds.map((s) => BigInt(s));
  const n = await tx.$executeRaw`
    UPDATE event_seats SET price = ${price}
     WHERE event_id = ${eventId}::uuid AND id = ANY(${ids}::bigint[]) AND state <> 'sold'
       AND (hold_order_id IS NULL OR hold_expires_at <= now())`;
  await tx.$executeRaw`
    UPDATE events SET min_price = (SELECT min(price) FROM event_seats WHERE event_id = ${eventId}::uuid),
                      max_price = (SELECT max(price) FROM event_seats WHERE event_id = ${eventId}::uuid)
     WHERE id = ${eventId}::uuid`;
  effects.emit(rooms.event(eventId), WS.seatsResync, { eventId });
  return n;
}

/** Block / unblock seats that are not for sale (guests, tech zone). Sold or held seats are skipped. */
export async function setSeatsBlocked(tx: Tx, effects: Effects, organizerId: string, eventId: string, seatIds: number[], blocked: boolean): Promise<number> {
  const ev = await ownEvent(tx, organizerId, eventId, 'FOR UPDATE');
  if (!['draft', 'on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) throw conflict('EVENT_STATUS_CONFLICT', `Event is ${ev.status}`);
  const ids = seatIds.map((s) => BigInt(s));
  const changed = blocked
    ? await tx.$queryRaw<{ id: bigint }[]>`
        UPDATE event_seats SET state = 'blocked'
         WHERE event_id = ${eventId}::uuid AND id = ANY(${ids}::bigint[]) AND state = 'free'
           AND (hold_order_id IS NULL OR hold_expires_at <= now())
         RETURNING id`
    : await tx.$queryRaw<{ id: bigint }[]>`
        UPDATE event_seats SET state = 'free' WHERE event_id = ${eventId}::uuid AND id = ANY(${ids}::bigint[]) AND state = 'blocked'
         RETURNING id`;
  effects.seats(await recordSeatChange(tx, eventId, changed.map((c) => c.id)));
  return changed.length;
}

export async function createPromo(
  tx: Tx,
  organizerId: string,
  eventId: string,
  input: { code: string; kind: 'percent' | 'fixed'; value: number; maxUses: number },
): Promise<string> {
  await ownEvent(tx, organizerId, eventId);
  try {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO promo_codes (event_id, code, kind, value, max_uses)
      VALUES (${eventId}::uuid, ${input.code}, ${input.kind}::"PromoKind", ${input.value}, ${input.maxUses}) RETURNING id`;
    return rows[0]!.id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && /23505|unique/i.test(err.message)) {
      throw conflict('CONFLICT', 'Promo code already exists for this event');
    }
    throw err;
  }
}

/** Reschedule: buyers get an e-mail; for 14 days they may refund the full ticket price. */
export async function rescheduleEvent(tx: Tx, effects: Effects, organizerId: string, eventId: string, startsAt: Date): Promise<void> {
  const ev = await ownEvent(tx, organizerId, eventId, 'FOR UPDATE');
  if (!['on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) throw conflict('EVENT_STATUS_CONFLICT', `Event is ${ev.status}`);
  const now = (await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`)[0]!.now;
  if (startsAt <= now) throw new AppError('VALIDATION_ERROR', 400, 'New date must be in the future', { fields: { startsAt: 'in the past' } });
  await tx.$executeRaw`
    UPDATE events SET status = 'rescheduled', starts_at = ${startsAt}, rescheduled_at = now(), updated_at = now(),
           sales_start_at = least(sales_start_at, ${startsAt}::timestamptz - interval '1 minute')
     WHERE id = ${eventId}::uuid`;
  const version = startsAt.toISOString();
  const recipients = await tx.$queryRaw<{ email: string }[]>`
    SELECT DISTINCT u.email FROM tickets t JOIN users u ON u.id = t.owner_id
     WHERE t.event_id = ${eventId}::uuid AND t.status = 'valid'`;
  for (const r of recipients) {
    await enqueueEmail(tx, effects, {
      dedupKey: `rescheduled:${eventId}:${version}:${r.email}`,
      to: r.email,
      subject: `Event rescheduled: ${ev.title}`,
      template: 'event_rescheduled',
      payload: { eventId, startsAt: version },
    });
  }
  effects.emit(rooms.event(eventId), WS.seatsResync, { eventId });
}

/**
 * Cancellation: the event row is switched to `cancelled` under an exclusive lock, so sales and
 * transfers stop immediately (they take a shared lock and re-check the status). Refunds run in the
 * background `mass-cancel` job. Calling cancel again returns the same cancellation (no duplicates).
 */
export async function cancelEvent(tx: Tx, effects: Effects, organizerId: string, eventId: string): Promise<{ alreadyCancelled: boolean }> {
  const ev = await ownEvent(tx, organizerId, eventId, 'FOR UPDATE');
  if (ev.status === 'cancelled') {
    effects.job({ queue: QUEUES.cancellation, name: 'mass-cancel', data: { eventId }, jobId: jobIds.massCancel(eventId) });
    return { alreadyCancelled: true };
  }
  if (!['draft', 'on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) throw conflict('EVENT_STATUS_CONFLICT', `Event is ${ev.status}`);
  await tx.$executeRaw`UPDATE events SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = ${eventId}::uuid`;
  const total = (
    await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM orders o
       WHERE o.event_id = ${eventId}::uuid AND o.status IN ('paid', 'partially_refunded') AND o.refunded_amount < o.paid_amount
         AND EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.status = 'valid')`
  )[0]!.n;
  await tx.$executeRaw`
    INSERT INTO cancellations (event_id, total_orders, requested_by, status, completed_at)
    VALUES (${eventId}::uuid, ${Number(total)}, ${organizerId}::uuid,
            ${Number(total) === 0 ? 'completed' : 'running'}::"CancellationStatus", ${Number(total) === 0 ? new Date() : null})
    ON CONFLICT (event_id) DO NOTHING`;
  // live holds end now
  await tx.$executeRaw`
    UPDATE orders SET hold_expires_at = least(hold_expires_at, now()) WHERE event_id = ${eventId}::uuid AND status IN ('holding', 'awaiting_payment')`;
  effects.job({ queue: QUEUES.cancellation, name: 'mass-cancel', data: { eventId }, jobId: jobIds.massCancel(eventId) });
  effects.emit(rooms.event(eventId), WS.seatsResync, { eventId });
  return { alreadyCancelled: false };
}

/** Events whose show is over become `finished` (6h after start). */
export async function finishEvents(tx: Tx): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE events SET status = 'finished', updated_at = now()
     WHERE status IN ('on_sale', 'sold_out', 'rescheduled') AND starts_at + interval '6 hours' <= now()
     RETURNING id`;
  return rows.map((r) => r.id);
}

/**
 * Payout 3 days after the event: organizer gets sales − refunds − commission (8%, rounded down).
 * Exactly once: event status transition finished → paid_out + payouts PK + ledger idempotency keys.
 */
export async function payoutEvent(tx: Tx, eventId: string, d: RuleDurations): Promise<'paid' | 'not_due' | 'noop'> {
  const ev = (
    await tx.$queryRaw<{ id: string; organizer_id: string; status: string; due: boolean }[]>`
      SELECT id, organizer_id, status::text,
             starts_at + make_interval(secs => ${d.payoutDelaySeconds}) <= now() AS due
        FROM events WHERE id = ${eventId}::uuid FOR UPDATE`
  )[0];
  if (!ev || ev.status !== 'finished') return 'noop';
  if (!ev.due) return 'not_due';
  const acc = ACCOUNTS.organizerPayable(ev.organizer_id);
  const sums = (
    await tx.$queryRaw<{ sales: bigint | null; refunds: bigint | null }[]>`
      SELECT -sum(e.amount) FILTER (WHERE t.kind = 'payment_captured') AS sales,
              sum(e.amount) FILTER (WHERE t.kind = 'refund_approved')  AS refunds
        FROM ledger_transactions t
        JOIN ledger_entries e ON e.transaction_id = t.id
        JOIN ledger_accounts a ON a.id = e.account_id AND a.code = ${acc}
       WHERE t.event_id = ${eventId}::uuid`
  )[0]!;
  const sales = Number(sums.sales ?? 0);
  const refunds = Number(sums.refunds ?? 0);
  const p = payoutAmount(sales, refunds);
  await postLedger(tx, {
    kind: 'commission',
    idempotencyKey: `commission:${eventId}`,
    eventId,
    organizerId: ev.organizer_id,
    lines: [
      { account: acc, amount: p.commission },
      { account: ACCOUNTS.commission, amount: -p.commission },
    ],
  });
  await postLedger(tx, {
    kind: 'payout',
    idempotencyKey: `payout:${eventId}`,
    eventId,
    organizerId: ev.organizer_id,
    lines: [
      { account: acc, amount: p.payout },
      { account: ACCOUNTS.providerCash, amount: -p.payout },
    ],
  });
  await tx.$executeRaw`
    INSERT INTO payouts (event_id, organizer_id, sales, refunds, commission, amount)
    VALUES (${eventId}::uuid, ${ev.organizer_id}::uuid, ${sales}, ${refunds}, ${p.commission}, ${p.payout})
    ON CONFLICT (event_id) DO NOTHING`;
  await tx.$executeRaw`UPDATE events SET status = 'paid_out', updated_at = now() WHERE id = ${eventId}::uuid`;
  return 'paid';
}
