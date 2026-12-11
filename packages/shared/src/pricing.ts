import { RULES } from './rules';
import { type Kop, percentFloor, percentRound } from './money';

export type PromoKind = 'percent' | 'fixed';
export type PromoInput = { kind: PromoKind; value: number };

/** Service fee: 5% of the ticket price (before any discount), at least 20 ₴. Paid by the buyer. */
export function serviceFee(price: Kop): Kop {
  return Math.max(percentRound(price, RULES.serviceFeePercent), RULES.serviceFeeMinKop);
}

export type PricedLine = { price: Kop; discount: Kop; fee: Kop; paid: Kop };
export type OrderTotals = {
  lines: PricedLine[];
  subtotal: Kop;
  discount: Kop;
  serviceFee: Kop;
  total: Kop;
};

/**
 * Prices an order. The promo applies to ticket prices only, never to the service fee.
 * A fixed discount is capped by the subtotal and allocated across lines proportionally
 * (largest remainder), so every line knows exactly what was paid for it — needed for refunds.
 */
export function priceOrder(prices: Kop[], promo?: PromoInput | null): OrderTotals {
  const subtotal = prices.reduce((sum, p) => sum + p, 0);
  let discounts: Kop[] = prices.map(() => 0);
  if (promo && subtotal > 0) {
    if (promo.kind === 'percent') {
      const pct = Math.min(Math.max(promo.value, 0), 100);
      discounts = prices.map((p) => percentFloor(p, pct));
    } else {
      const total = Math.min(Math.max(promo.value, 0), subtotal);
      discounts = allocateProportionally(total, prices);
    }
  }
  const lines = prices.map((price, i) => {
    const discount = discounts[i] ?? 0;
    const fee = serviceFee(price);
    return { price, discount, fee, paid: price - discount + fee };
  });
  const discount = discounts.reduce((s, d) => s + d, 0);
  const fee = lines.reduce((s, l) => s + l.fee, 0);
  return { lines, subtotal, discount, serviceFee: fee, total: subtotal - discount + fee };
}

/** Splits `amount` across `weights` proportionally; parts are integers and sum exactly to `amount`. */
export function allocateProportionally(amount: Kop, weights: Kop[]): Kop[] {
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / totalWeight);
  const parts = raw.map((r) => Math.floor(r));
  let rest = amount - parts.reduce((s, p) => s + p, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    parts[i] = (parts[i] ?? 0) + 1;
    rest -= 1;
  }
  return parts;
}

/** Platform commission: 8% of net ticket revenue, rounded down (in the organizer's favour). */
export function commission(netTicketRevenue: Kop): Kop {
  if (netTicketRevenue <= 0) return 0;
  return percentFloor(netTicketRevenue, RULES.commissionPercent);
}

/** Payout = sales − refunds − commission. */
export function payoutAmount(sales: Kop, refunds: Kop): { net: Kop; commission: Kop; payout: Kop } {
  const net = sales - refunds;
  const c = commission(net);
  return { net, commission: c, payout: net - c };
}
