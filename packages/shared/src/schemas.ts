import { z } from 'zod';
import { CATEGORIES, RULES } from './rules';

const kop = z.number().int().min(0).max(100_000_000);
const id = z.string().uuid();
const isoDate = z.coerce.date();
const boolish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

// ---------- auth ----------
export const LoginInput = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(1).max(200),
});
export const RegisterInput = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(100),
});

// ---------- search ----------
export const SEARCH_SORTS = ['date_asc', 'date_desc', 'price_asc', 'price_desc', 'popular'] as const;
export const EventSearchQuery = z.object({
  q: z.string().trim().max(100).optional(),
  city: z.string().trim().max(100).optional(),
  category: z.enum(CATEGORIES).optional(),
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
  priceMin: z.coerce.number().int().min(0).optional(),
  priceMax: z.coerce.number().int().min(0).optional(),
  available: boolish.optional(),
  sort: z.enum(SEARCH_SORTS).default('date_asc'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type EventSearchQuery = z.infer<typeof EventSearchQuery>;

// ---------- venues ----------
export const VenueRowInput = z.object({
  label: z.string().min(1).max(10),
  x: z.number().min(0).max(100_000),
  y: z.number().min(0).max(100_000),
  count: z.number().int().min(1).max(500),
  step: z.number().min(1).max(100).default(12),
  /** seat numbers (1-based) that do not exist in this row (gaps) */
  skip: z.array(z.number().int().min(1)).max(500).default([]),
});
export const VenueZoneInput = z
  .object({
    key: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/i),
    name: z.string().min(1).max(100),
    kind: z.enum(['seated', 'ga']),
    color: z.string().regex(/^#[0-9a-f]{6}$/i).default('#6366f1'),
    rows: z.array(VenueRowInput).max(500).default([]),
    /** dance floor (general admission): sold by quantity */
    capacity: z.number().int().min(1).max(50_000).optional(),
    rect: z
      .object({ x: z.number().min(0), y: z.number().min(0), w: z.number().min(1), h: z.number().min(1) })
      .optional(),
  })
  .superRefine((zone, ctx) => {
    if (zone.kind === 'ga' && (!zone.capacity || !zone.rect)) {
      ctx.addIssue({ code: 'custom', message: 'GA zone needs capacity and rect', path: ['capacity'] });
    }
    if (zone.kind === 'seated' && zone.rows.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'Seated zone needs rows', path: ['rows'] });
    }
  });
export const VenueLayoutInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    city: z.string().trim().min(1).max(100),
    width: z.number().int().min(100).max(20_000),
    height: z.number().int().min(100).max(20_000),
    zones: z.array(VenueZoneInput).min(1).max(50),
  })
  .superRefine((layout, ctx) => {
    const keys = new Set<string>();
    let total = 0;
    layout.zones.forEach((zone, i) => {
      if (keys.has(zone.key)) ctx.addIssue({ code: 'custom', message: 'Duplicate zone key', path: ['zones', i, 'key'] });
      keys.add(zone.key);
      total += zone.kind === 'ga' ? (zone.capacity ?? 0) : zone.rows.reduce((s, r) => s + r.count - r.skip.length, 0);
    });
    if (total > 20_000) ctx.addIssue({ code: 'custom', message: 'Venue cannot exceed 20 000 places', path: ['zones'] });
  });
export type VenueLayoutInput = z.infer<typeof VenueLayoutInput>;

// ---------- events ----------
export const CreateEventInput = z
  .object({
    venueId: id,
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(5000).default(''),
    category: z.enum(CATEGORIES),
    startsAt: isoDate,
    salesStartAt: isoDate,
    perUserLimit: z.number().int().min(1).max(50).default(RULES.defaultPerUserLimit),
    zonePrices: z.array(z.object({ zoneKey: z.string().min(1), price: kop.min(1) })).min(1),
    queueThreshold: z.number().int().min(0).max(1_000_000).default(RULES.queueThreshold),
    queueCapacity: z.number().int().min(1).max(100_000).default(RULES.queueCapacity),
  })
  .refine((e) => e.salesStartAt < e.startsAt, { message: 'Sales must start before the event', path: ['salesStartAt'] });
export type CreateEventInput = z.infer<typeof CreateEventInput>;

export const SeatIdsInput = z.object({
  seatIds: z.array(z.coerce.number().int().positive()).min(1).max(20_000),
});
export const SetSeatPriceInput = SeatIdsInput.extend({ price: kop.min(1) });
export const SetSeatBlockedInput = SeatIdsInput.extend({ blocked: z.boolean() });
export const RescheduleInput = z.object({ startsAt: isoDate });

// ---------- holds / orders ----------
export const HoldInput = z
  .object({
    seatIds: z.array(z.coerce.number().int().positive()).max(RULES.maxSeatsPerOrder).default([]),
    ga: z
      .object({ zoneKey: z.string().min(1), quantity: z.number().int().min(1).max(RULES.maxSeatsPerOrder) })
      .optional(),
  })
  .refine((v) => v.seatIds.length > 0 || v.ga, { message: 'Choose seats or a dance floor quantity', path: ['seatIds'] });
export type HoldInput = z.infer<typeof HoldInput>;

export const ApplyPromoInput = z.object({ code: z.string().trim().toUpperCase().min(2).max(40) });
export const CheckoutInput = z.object({ locale: z.enum(['uk', 'en', 'pl']).default('uk') });

export const CreatePromoInput = z
  .object({
    code: z.string().trim().toUpperCase().min(2).max(40).regex(/^[A-Z0-9_-]+$/),
    kind: z.enum(['percent', 'fixed']),
    value: z.number().int().min(1),
    maxUses: z.number().int().min(1).max(1_000_000),
  })
  .refine((p) => p.kind !== 'percent' || p.value <= 100, { message: 'Percent must be ≤ 100', path: ['value'] });

// ---------- tickets ----------
export const RefundTicketInput = z.object({ reason: z.string().trim().max(500).optional() });
export const TransferInput = z.object({ email: z.string().trim().toLowerCase().email() });
export const CheckinInput = z.object({ code: z.string().trim().min(5).max(200), gate: z.string().trim().min(1).max(20) });

// ---------- finance ----------
export const PeriodQuery = z
  .object({ from: isoDate, to: isoDate })
  .refine((p) => p.from <= p.to, { message: 'from must be before to', path: ['from'] });
export const ManualRefundInput = z.object({
  amount: kop.min(1).optional(),
  reason: z.string().trim().min(3).max(500),
});
export const RetryJobInput = z.object({ kind: z.string().min(1).max(40), id: z.string().min(1).max(100) });

// ---------- common ----------
export const IdParam = z.object({ id });
export const PageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
