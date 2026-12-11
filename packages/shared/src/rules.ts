/** Business rules from the assignment. Durations are defaults; servers may override them via env for tests. */
export const RULES = {
  holdTtlSeconds: 10 * 60,
  maxSeatsPerOrder: 6,
  defaultPerUserLimit: 6,
  queueThreshold: 500,
  queueCapacity: 200,
  queueAdmitTtlSeconds: 5 * 60,
  waitlistOfferTtlSeconds: 30 * 60,
  serviceFeePercent: 5,
  serviceFeeMinKop: 20_00,
  commissionPercent: 8,
  refundFullDays: 7,
  refundHalfDays: 2,
  refundHalfPercent: 50,
  rescheduleFullRefundDays: 14,
  transferCutoffSeconds: 60 * 60,
  payoutDelaySeconds: 3 * 24 * 60 * 60,
} as const;

export type RuleDurations = {
  holdTtlSeconds: number;
  queueAdmitTtlSeconds: number;
  waitlistOfferTtlSeconds: number;
  payoutDelaySeconds: number;
  transferCutoffSeconds: number;
  /** Multiplies the day-based refund windows (2/7/14 days). 1 in prod, tiny in tests. */
  daySeconds: number;
};

export function ruleDurationsFromEnv(env: Record<string, string | undefined>): RuleDurations {
  const num = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${key}: ${raw}`);
    return value;
  };
  return {
    holdTtlSeconds: num('HOLD_TTL_SECONDS', RULES.holdTtlSeconds),
    queueAdmitTtlSeconds: num('QUEUE_ADMIT_TTL_SECONDS', RULES.queueAdmitTtlSeconds),
    waitlistOfferTtlSeconds: num('WAITLIST_OFFER_TTL_SECONDS', RULES.waitlistOfferTtlSeconds),
    payoutDelaySeconds: num('PAYOUT_DELAY_SECONDS', RULES.payoutDelaySeconds),
    transferCutoffSeconds: num('TRANSFER_CUTOFF_SECONDS', RULES.transferCutoffSeconds),
    daySeconds: num('DAY_SECONDS', 24 * 60 * 60),
  };
}

export const ORDER_STATUSES = [
  'holding',
  'awaiting_payment',
  'paid',
  'expired',
  'partially_refunded',
  'refunded',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const EVENT_STATUSES = [
  'draft',
  'on_sale',
  'sold_out',
  'rescheduled',
  'cancelled',
  'finished',
  'paid_out',
] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** Event statuses in which tickets can be bought and transferred. */
export const SELLABLE_EVENT_STATUSES: readonly EventStatus[] = ['on_sale', 'sold_out', 'rescheduled'];

export const ROLES = ['buyer', 'organizer', 'controller', 'finance'] as const;
export type Role = (typeof ROLES)[number];

export const SEAT_STATUSES = ['free', 'held', 'sold', 'unavailable'] as const;
export type SeatStatus = (typeof SEAT_STATUSES)[number];

export const TICKET_STATUSES = ['valid', 'transferred', 'refunded', 'cancelled'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const CATEGORIES = ['rock', 'pop', 'jazz', 'classical', 'electronic', 'hiphop', 'folk', 'metal'] as const;
export type Category = (typeof CATEGORIES)[number];

export const LOCALES = ['uk', 'en', 'pl'] as const;
export type Locale = (typeof LOCALES)[number];
