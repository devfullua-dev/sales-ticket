import type { CheckinResult, RuleDurations } from '@tickets/shared';
import { rooms, WS } from '@tickets/shared';
import type { Tx } from './db';
import { AppError, conflict, forbidden, notFound } from './errors';
import type { Effects } from './effects';
import { addHistory, enqueueEmail } from './outbox';
import { newNonce, parseQr, verifyQr } from './qr';

type TicketRow = {
  id: bigint;
  order_id: string;
  event_id: string;
  event_seat_id: bigint;
  owner_id: string;
  status: string;
  nonce: string;
  paid_price: number;
  fee: number;
  checked_in_at: Date | null;
  checked_in_gate: string | null;
};

/**
 * Transfer to another account by e-mail, not later than 1h before the start.
 * The old ticket becomes `transferred` (its QR is rejected with "ticket transferred");
 * the recipient gets a new ticket row with a new nonce → a new QR.
 */
export async function transferTicket(
  tx: Tx,
  effects: Effects,
  userId: string,
  ticketId: bigint,
  recipientEmail: string,
  d: RuleDurations,
): Promise<{ newTicketId: bigint; recipientId: string }> {
  const t = (await tx.$queryRaw<TicketRow[]>`SELECT * FROM tickets WHERE id = ${ticketId} FOR UPDATE`)[0];
  if (!t) throw notFound('Ticket');
  if (t.owner_id !== userId) throw forbidden();
  if (t.status !== 'valid' || t.checked_in_at) throw conflict('TICKET_NOT_VALID', 'Ticket is not valid');
  const ev = (
    await tx.$queryRaw<{ status: string; starts_at: Date; title: string; now: Date }[]>`
      SELECT status::text, starts_at, title, now() AS now FROM events WHERE id = ${t.event_id}::uuid FOR SHARE`
  )[0]!;
  if (!['on_sale', 'sold_out', 'rescheduled'].includes(ev.status)) {
    throw conflict('EVENT_NOT_ON_SALE', 'Transfers are closed for this event');
  }
  if (ev.starts_at.getTime() - ev.now.getTime() < d.transferCutoffSeconds * 1000) {
    throw conflict('TRANSFER_TOO_LATE', 'Transfers close one hour before the start');
  }
  const recipient = (await tx.$queryRaw<{ id: string; email: string }[]>`
    SELECT id, email FROM users WHERE email = ${recipientEmail.toLowerCase()}`)[0];
  if (!recipient) throw new AppError('RECIPIENT_NOT_FOUND', 404, 'No account with this e-mail');
  if (recipient.id === userId) throw new AppError('TRANSFER_TO_SELF', 422, 'You already own this ticket');

  await tx.$executeRaw`UPDATE tickets SET status = 'transferred', updated_at = now() WHERE id = ${ticketId}`;
  const created = await tx.$queryRaw<{ id: bigint }[]>`
    INSERT INTO tickets (order_id, event_id, event_seat_id, owner_id, nonce, paid_price, fee, previous_ticket_id)
    VALUES (${t.order_id}::uuid, ${t.event_id}::uuid, ${t.event_seat_id}, ${recipient.id}::uuid, ${newNonce()},
            ${t.paid_price}, ${t.fee}, ${ticketId})
    RETURNING id`;
  const newTicketId = created[0]!.id;
  await addHistory(tx, t.order_id, 'ticket_transferred', { id: userId, role: 'buyer' }, {
    toUserId: recipient.id,
    newTicketId: newTicketId.toString(),
  }, ticketId);
  await enqueueEmail(tx, effects, {
    dedupKey: `ticket_received:${newTicketId}`,
    to: recipient.email,
    subject: `You received a ticket: ${ev.title}`,
    template: 'ticket_received',
    payload: { ticketId: newTicketId.toString() },
  });
  effects.emit(rooms.user(recipient.id), WS.notification, { kind: 'ticket_received', ticketId: newTicketId.toString() });
  effects.emit(rooms.user(userId), WS.notification, { kind: 'ticket_transferred', ticketId: ticketId.toString() });
  return { newTicketId, recipientId: recipient.id };
}

export type CheckinOutcome = {
  result: CheckinResult;
  ticketId: string | null;
  seat: { zone: string; row: string | null; number: number | null } | null;
  checkedInAt: Date | null;
  gate: string | null;
};

/**
 * Gate check. The signature is verified first (forged/edited → INVALID_CODE), then the ticket state.
 * Admission is a conditional UPDATE (`checked_in_at IS NULL`), so the same ticket scanned at two
 * gates at once is admitted exactly once. No buyer personal data is returned.
 */
export async function checkIn(
  tx: Tx,
  qrSecret: string,
  controller: { id: string; role: 'controller' | 'organizer' },
  eventId: string,
  code: string,
  gate: string,
): Promise<CheckinOutcome> {
  const empty = { ticketId: null, seat: null, checkedInAt: null, gate: null };
  const parsed = parseQr(code);
  if (!parsed) return { result: 'INVALID_CODE', ...empty };
  const t = (await tx.$queryRaw<TicketRow[]>`SELECT * FROM tickets WHERE id = ${parsed.ticketId}`)[0];
  if (!t) return { result: verifyQr(qrSecret, parsed, eventId) ? 'NOT_FOUND' : 'INVALID_CODE', ...empty };
  if (!verifyQr(qrSecret, parsed, t.event_id) || parsed.nonce !== t.nonce) return { result: 'INVALID_CODE', ...empty };
  const seat = (
    await tx.$queryRaw<{ zone: string; row: string | null; number: number | null }[]>`
      SELECT z.name AS zone, s.row_label AS row, s.number FROM event_seats s
        JOIN event_zones z ON z.event_id = s.event_id AND z.key = s.zone_key WHERE s.id = ${t.event_seat_id}`
  )[0] ?? null;
  const base = { ticketId: t.id.toString(), seat };
  if (t.event_id !== eventId) return { result: 'WRONG_EVENT', ...base, checkedInAt: null, gate: null };
  if (t.status === 'transferred') return { result: 'TRANSFERRED', ...base, checkedInAt: null, gate: null };
  if (t.status === 'refunded') return { result: 'REFUNDED', ...base, checkedInAt: null, gate: null };
  if (t.status === 'cancelled') return { result: 'CANCELLED', ...base, checkedInAt: null, gate: null };

  const admitted = await tx.$queryRaw<{ checked_in_at: Date }[]>`
    UPDATE tickets SET checked_in_at = now(), checked_in_gate = ${gate}, updated_at = now()
     WHERE id = ${t.id} AND status = 'valid' AND checked_in_at IS NULL
     RETURNING checked_in_at`;
  if (admitted[0]) {
    await addHistory(tx, t.order_id, 'checked_in', controller, { gate }, t.id);
    return { result: 'ADMITTED', ...base, checkedInAt: admitted[0].checked_in_at, gate };
  }
  const now = (await tx.$queryRaw<TicketRow[]>`SELECT * FROM tickets WHERE id = ${t.id}`)[0]!;
  return { result: 'ALREADY_USED', ...base, checkedInAt: now.checked_in_at, gate: now.checked_in_gate };
}

export async function checkinStats(tx: Tx, eventId: string): Promise<{ checkedIn: number; expected: number }> {
  const r = (
    await tx.$queryRaw<{ checked_in: bigint; total: bigint }[]>`
      SELECT count(*) FILTER (WHERE checked_in_at IS NOT NULL) AS checked_in, count(*) AS total
        FROM tickets WHERE event_id = ${eventId}::uuid AND status = 'valid'`
  )[0];
  const checkedIn = Number(r?.checked_in ?? 0);
  return { checkedIn, expected: Number(r?.total ?? 0) - checkedIn };
}
