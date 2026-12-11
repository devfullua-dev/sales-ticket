import { describe, expect, it } from 'vitest';
import { allocateProportionally, commission, payoutAmount, priceOrder, serviceFee } from './pricing';
import { quoteRefund } from './refunds';
import { formatMoney } from './money';
import { HoldInput, VenueLayoutInput } from './schemas';

const DAY = 24 * 3600 * 1000;

describe('service fee', () => {
  it('is 5% of the price', () => expect(serviceFee(100_000)).toBe(5_000));
  it('is at least 20 ₴', () => expect(serviceFee(10_000)).toBe(2_000));
});

describe('priceOrder', () => {
  it('percent promo does not touch the fee', () => {
    const t = priceOrder([100_000, 100_000], { kind: 'percent', value: 10 });
    expect(t.discount).toBe(20_000);
    expect(t.serviceFee).toBe(10_000);
    expect(t.total).toBe(200_000 - 20_000 + 10_000);
  });
  it('fixed promo is capped by subtotal and allocated exactly', () => {
    const t = priceOrder([30_000, 70_001], { kind: 'fixed', value: 1_000_000 });
    expect(t.discount).toBe(100_001);
    expect(t.lines.map((l) => l.discount)).toEqual([30_000, 70_001]);
    expect(t.total).toBe(t.serviceFee);
  });
  it('allocation sums exactly', () => {
    const parts = allocateProportionally(1001, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1001);
  });
});

describe('commission & payout', () => {
  it('rounds commission down in organizer favour', () => {
    expect(commission(1_299)).toBe(103); // 103.92 → 103
  });
  it('payout = sales − refunds − commission', () => {
    const p = payoutAmount(1_000_000, 100_000);
    expect(p.commission).toBe(72_000);
    expect(p.payout).toBe(1_000_000 - 100_000 - 72_000);
  });
});

describe('quoteRefund', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const base = { paidPrice: 100_000, fee: 5_000, eventStatus: 'on_sale' as const, rescheduledAt: null, now };
  it('> 7 days → full price without fee', () => {
    const q = quoteRefund({ ...base, eventStartsAt: new Date(now.getTime() + 8 * DAY) });
    expect(q).toMatchObject({ allowed: true, amount: 100_000, policy: 'full_price' });
  });
  it('2–7 days → 50%', () => {
    const q = quoteRefund({ ...base, eventStartsAt: new Date(now.getTime() + 3 * DAY) });
    expect(q).toMatchObject({ allowed: true, amount: 50_000 });
  });
  it('< 2 days → not allowed', () => {
    const q = quoteRefund({ ...base, eventStartsAt: new Date(now.getTime() + DAY) });
    expect(q).toMatchObject({ allowed: false, reason: 'TOO_LATE' });
  });
  it('cancelled → 100% with fee', () => {
    const q = quoteRefund({ ...base, eventStatus: 'cancelled', eventStartsAt: new Date(now.getTime() + DAY) });
    expect(q).toMatchObject({ allowed: true, amount: 105_000 });
  });
  it('rescheduled within 14 days → full price even close to the event', () => {
    const q = quoteRefund({
      ...base,
      eventStatus: 'rescheduled',
      rescheduledAt: new Date(now.getTime() - 13 * DAY),
      eventStartsAt: new Date(now.getTime() + DAY),
    });
    expect(q).toMatchObject({ allowed: true, amount: 100_000, policy: 'rescheduled_full_price' });
  });
  it('rescheduled more than 14 days ago → normal rules', () => {
    const q = quoteRefund({
      ...base,
      eventStatus: 'rescheduled',
      rescheduledAt: new Date(now.getTime() - 15 * DAY),
      eventStartsAt: new Date(now.getTime() + DAY),
    });
    expect(q.allowed).toBe(false);
  });
  it('supports shortened days for tests', () => {
    const q = quoteRefund({ ...base, eventStartsAt: new Date(now.getTime() + 8_000), daySeconds: 1 });
    expect(q).toMatchObject({ allowed: true, policy: 'full_price' });
  });
});

describe('formatMoney', () => {
  it('uk', () => expect(formatMoney(123_450, 'uk').replace(/\s/g, ' ')).toBe('1 234,50 ₴'));
  it('pl', () => expect(formatMoney(123_450, 'pl').replace(/\s/g, ' ')).toBe('1 234,50 ₴'));
  it('en', () => expect(formatMoney(123_450, 'en')).toBe('₴1,234.50'));
});

describe('schemas', () => {
  it('hold needs seats or GA', () => {
    expect(HoldInput.safeParse({}).success).toBe(false);
    expect(HoldInput.safeParse({ seatIds: [1, 2] }).success).toBe(true);
    expect(HoldInput.safeParse({ seatIds: [1, 2, 3, 4, 5, 6, 7] }).success).toBe(false);
  });
  it('venue layout validates GA', () => {
    const r = VenueLayoutInput.safeParse({
      name: 'X', city: 'Kyiv', width: 500, height: 500,
      zones: [{ key: 'floor', name: 'Floor', kind: 'ga' }],
    });
    expect(r.success).toBe(false);
  });
});
