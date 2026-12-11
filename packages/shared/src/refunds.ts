import { RULES, type EventStatus } from './rules';
import { type Kop, percentFloor } from './money';

export type RefundPolicy = 'full_with_fee' | 'full_price' | 'half_price' | 'rescheduled_full_price';

export type RefundQuote =
  | { allowed: true; policy: RefundPolicy; ticketPart: Kop; feePart: Kop; amount: Kop }
  | { allowed: false; reason: 'TOO_LATE' | 'EVENT_PASSED' | 'NOT_REFUNDABLE_STATUS' };

export type RefundInput = {
  /** What the buyer paid for the ticket itself (price − discount). */
  paidPrice: Kop;
  /** Service fee paid for this ticket. */
  fee: Kop;
  eventStatus: EventStatus;
  eventStartsAt: Date;
  rescheduledAt: Date | null;
  now: Date;
  /** Length of a "day" in seconds (24h in production, shortened in tests). */
  daySeconds?: number;
};

/**
 * Refund rules:
 *  - event cancelled → 100% including the service fee;
 *  - within 14 days after a reschedule → full ticket price regardless of how close the event is;
 *  - more than 7 days before the event → full ticket price (fee is not refunded);
 *  - 2–7 days → 50% of the ticket price (rounded down);
 *  - less than 2 days → not refundable.
 */
export function quoteRefund(input: RefundInput): RefundQuote {
  const day = (input.daySeconds ?? 24 * 60 * 60) * 1000;
  if (input.eventStatus === 'cancelled') {
    return { allowed: true, policy: 'full_with_fee', ticketPart: input.paidPrice, feePart: input.fee, amount: input.paidPrice + input.fee };
  }
  if (!['on_sale', 'sold_out', 'rescheduled'].includes(input.eventStatus)) {
    return { allowed: false, reason: 'NOT_REFUNDABLE_STATUS' };
  }
  const untilStart = input.eventStartsAt.getTime() - input.now.getTime();
  if (untilStart <= 0) return { allowed: false, reason: 'EVENT_PASSED' };
  if (
    input.rescheduledAt &&
    input.now.getTime() - input.rescheduledAt.getTime() <= RULES.rescheduleFullRefundDays * day
  ) {
    return { allowed: true, policy: 'rescheduled_full_price', ticketPart: input.paidPrice, feePart: 0, amount: input.paidPrice };
  }
  if (untilStart > RULES.refundFullDays * day) {
    return { allowed: true, policy: 'full_price', ticketPart: input.paidPrice, feePart: 0, amount: input.paidPrice };
  }
  if (untilStart >= RULES.refundHalfDays * day) {
    const part = percentFloor(input.paidPrice, RULES.refundHalfPercent);
    return { allowed: true, policy: 'half_price', ticketPart: part, feePart: 0, amount: part };
  }
  return { allowed: false, reason: 'TOO_LATE' };
}
