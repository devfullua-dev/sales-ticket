import { z } from 'zod';
import { CATEGORIES, CHECKIN_RESULTS, EVENT_STATUSES, ORDER_STATUSES, ROLES, TICKET_STATUSES } from '@tickets/shared';

/** Response schemas (output side of the OpenAPI document). Dates are ISO strings. */
const iso = z.string();
const money = z.number().int();

export const UserOut = z.object({ id: z.string(), email: z.string(), name: z.string(), role: z.enum(ROLES) });
export const AuthOut = z.object({ token: z.string(), user: UserOut });

export const EventSummaryOut = z.object({
  id: z.string(),
  title: z.string(),
  city: z.string(),
  category: z.enum(CATEGORIES),
  startsAt: iso,
  salesStartAt: iso,
  status: z.enum(EVENT_STATUSES),
  minPrice: money,
  maxPrice: money,
  venueName: z.string(),
  hasSeats: z.boolean(),
});
export const EventSearchOut = z.object({
  items: z.array(EventSummaryOut),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  tookMs: z.number(),
});

export const ZoneOut = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.enum(['seated', 'ga']),
  color: z.string(),
  price: money,
  capacity: z.number().int(),
  rect: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable(),
});

export const EventDetailsOut = EventSummaryOut.extend({
  description: z.string(),
  perUserLimit: z.number().int(),
  organizerId: z.string(),
  venue: z.object({ id: z.string(), name: z.string(), width: z.number(), height: z.number() }),
  zones: z.array(ZoneOut),
  queue: z.object({ engaged: z.boolean(), threshold: z.number().int(), capacity: z.number().int() }),
  rescheduledAt: iso.nullable(),
  serverNow: iso,
});

/** Columnar seat map: 10 000 seats as parallel arrays (≈150 KB). status: 0 free, 1 held, 2 sold, 3 unavailable. */
export const SeatMapOut = z.object({
  eventId: z.string(),
  seq: z.number().int(),
  serverNow: iso,
  tookMs: z.number(),
  width: z.number(),
  height: z.number(),
  zones: z.array(ZoneOut.extend({ available: z.number().int() })),
  seats: z.object({
    ids: z.array(z.number().int()),
    x: z.array(z.number().int()),
    y: z.array(z.number().int()),
    zone: z.array(z.number().int()),
    row: z.array(z.string()),
    num: z.array(z.number().int()),
    price: z.array(money),
    status: z.array(z.number().int()),
    holdUntil: z.array(z.number().int().nullable()),
  }),
  ga: z.array(
    z.object({ zoneKey: z.string(), ids: z.array(z.number().int()), status: z.array(z.number().int()), holdUntil: z.array(z.number().int().nullable()) }),
  ),
});

export const QueueOut = z.object({
  status: z.enum(['none', 'waiting', 'admitted', 'done', 'expired']),
  position: z.number().int().nullable(),
  etaSeconds: z.number().int().nullable(),
  admittedUntil: iso.nullable(),
  engaged: z.boolean(),
  required: z.boolean(),
  serverNow: iso,
});

export const HoldOut = z.object({ orderId: z.string(), holdExpiresAt: iso, seatIds: z.array(z.number().int()), serverNow: iso });

export const OrderItemOut = z.object({
  seatId: z.number().int(),
  zone: z.string(),
  zoneKey: z.string(),
  kind: z.enum(['seated', 'ga']),
  row: z.string().nullable(),
  number: z.number().int().nullable(),
  price: money,
  discount: money,
  fee: money,
});
export const OrderOut = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  eventStartsAt: iso,
  status: z.enum(ORDER_STATUSES),
  holdExpiresAt: iso,
  serverNow: iso,
  items: z.array(OrderItemOut),
  subtotal: money,
  discount: money,
  serviceFee: money,
  total: money,
  paidAmount: money,
  refundedAmount: money,
  promoCode: z.string().nullable(),
  isWaitlistOffer: z.boolean(),
  payUrl: z.string().nullable(),
  payments: z.array(z.object({ id: z.string(), status: z.enum(['pending', 'succeeded', 'failed']), amount: money, createdAt: iso })),
  refunds: z.array(z.object({ id: z.string(), amount: money, reason: z.string(), status: z.enum(['pending', 'succeeded', 'failed']), createdAt: iso })),
  history: z.array(z.object({ kind: z.string(), actorRole: z.string(), actorId: z.string().nullable(), ticketId: z.string().nullable(), data: z.record(z.string(), z.unknown()), createdAt: iso })),
});
export const OrderListOut = z.object({ items: z.array(OrderOut.omit({ items: true, payments: true, refunds: true, history: true })) });
export const CheckoutOut = z.object({ orderId: z.string(), paymentId: z.string(), amount: money, payUrl: z.string() });

export const TicketOut = z.object({
  id: z.string(),
  orderId: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  eventStatus: z.enum(EVENT_STATUSES),
  startsAt: iso,
  venueName: z.string(),
  city: z.string(),
  seat: z.object({ zone: z.string(), kind: z.enum(['seated', 'ga']), row: z.string().nullable(), number: z.number().int().nullable() }),
  status: z.enum(TICKET_STATUSES),
  qr: z.string().nullable(),
  paidPrice: money,
  fee: money,
  checkedInAt: iso.nullable(),
  ownPurchase: z.boolean(),
  refund: z.object({
    allowed: z.boolean(),
    amount: money,
    policy: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  transferAllowed: z.boolean(),
});
export const TicketListOut = z.object({ items: z.array(TicketOut) });
export const RefundOut = z.object({ refundId: z.string(), amount: money });
export const TransferOut = z.object({ newTicketId: z.string() });
export const WaitlistOut = z.object({
  joined: z.boolean(),
  position: z.number().int().nullable(),
  offer: z.object({ orderId: z.string(), expiresAt: iso }).nullable(),
});

// ---------- organizer ----------
export const VenueOut = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  capacity: z.number().int(),
  width: z.number(),
  height: z.number(),
  layout: z.record(z.string(), z.unknown()),
});
export const VenueListOut = z.object({ items: z.array(VenueOut.omit({ layout: true })) });
export const IdOut = z.object({ id: z.string() });
export const CountOut = z.object({ updated: z.number().int() });
export const OrganizerEventOut = EventSummaryOut.extend({ capacity: z.number().int(), soldCount: z.number().int() });
export const OrganizerEventListOut = z.object({ items: z.array(OrganizerEventOut), total: z.number().int() });
export const PromoOut = z.object({ id: z.string(), code: z.string(), kind: z.enum(['percent', 'fixed']), value: z.number().int(), maxUses: z.number().int(), usedCount: z.number().int() });
export const PromoListOut = z.object({ items: z.array(PromoOut) });
export const CancellationOut = z.object({ eventId: z.string(), total: z.number().int(), refunded: z.number().int(), status: z.enum(['running', 'completed']) });
export const EventStatsOut = z.object({
  byHour: z.array(z.object({ hour: iso, tickets: z.number().int(), revenue: money })),
  byZone: z.array(z.object({ zoneKey: z.string(), name: z.string(), capacity: z.number().int(), sold: z.number().int(), revenue: money })),
  fill: z.object({ capacity: z.number().int(), sold: z.number().int(), held: z.number().int(), blocked: z.number().int(), percent: z.number() }),
  queue: z.object({ joined: z.number().int(), admitted: z.number().int(), reachedPayment: z.number().int() }),
  tookMs: z.number(),
});
export const PayoutListOut = z.object({
  items: z.array(z.object({ eventId: z.string(), eventTitle: z.string(), sales: money, refunds: money, commission: money, amount: money, createdAt: iso })),
});

// ---------- controller ----------
export const CheckinOut = z.object({
  result: z.enum(CHECKIN_RESULTS),
  ticketId: z.string().nullable(),
  seat: z.object({ zone: z.string(), row: z.string().nullable(), number: z.number().int().nullable() }).nullable(),
  checkedInAt: iso.nullable(),
  gate: z.string().nullable(),
  stats: z.object({ checkedIn: z.number().int(), expected: z.number().int() }),
});
export const CheckinStatsOut = z.object({ eventId: z.string(), title: z.string(), startsAt: iso, checkedIn: z.number().int(), expected: z.number().int() });
export const CheckinEventsOut = z.object({ items: z.array(CheckinStatsOut.omit({ checkedIn: true, expected: true })) });

// ---------- finance ----------
export const FinanceReportOut = z.object({
  from: iso,
  to: iso,
  tookMs: z.number(),
  totals: z.object({
    ticketSales: money,
    serviceFees: money,
    refundsApproved: money,
    refundsSettled: money,
    commission: money,
    payouts: money,
  }),
  byOrganizer: z.array(z.object({ organizerId: z.string(), name: z.string(), ticketSales: money, refunds: money, commission: money, payouts: money })),
  daily: z.array(z.object({ day: z.string(), ticketSales: money, serviceFees: money, refunds: money })),
});
export const ReconciliationOut = z.object({
  ledger: z.object({
    entriesSum: z.number().int(),
    entriesCount: z.number().int(),
    unbalancedTransactions: z.number().int(),
    accountMismatches: z.array(z.object({ code: z.string(), balance: z.number().int(), entriesSum: z.number().int() })),
    refundsPayableBalance: money,
    pendingRefunds: money,
    ok: z.boolean(),
  }),
  issues: z.array(z.object({ id: z.string(), kind: z.string(), entityId: z.string(), localStatus: z.string(), providerStatus: z.string(), detail: z.string().nullable(), detectedAt: iso })),
});
export const JobsOut = z.object({
  failures: z.array(z.object({ id: z.string(), queue: z.string(), jobName: z.string(), jobId: z.string(), error: z.string(), attempts: z.number().int(), failedAt: iso })),
  stuck: z.array(z.object({ kind: z.string(), id: z.string(), status: z.string(), since: iso, detail: z.string().nullable() })),
  queues: z.array(z.object({ name: z.string(), waiting: z.number().int(), active: z.number().int(), delayed: z.number().int(), failed: z.number().int() })),
});
export const RetryOut = z.object({ requeued: z.boolean() });
export const ServerTimeOut = z.object({ serverNow: iso });
export const HealthOut = z.object({ ok: z.boolean(), instance: z.string() });
