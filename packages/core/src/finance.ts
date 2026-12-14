import type { PrismaClient } from '@prisma/client';
import { toNum } from './db';

export type FinanceReport = {
  from: string;
  to: string;
  totals: {
    ticketSales: number;
    serviceFees: number;
    refundsApproved: number;
    refundsSettled: number;
    commission: number;
    payouts: number;
  };
  byOrganizer: { organizerId: string; name: string; ticketSales: number; refunds: number; commission: number; payouts: number }[];
  daily: { day: string; ticketSales: number; serviceFees: number; refunds: number }[];
};

/**
 * Period report from the pre-aggregated `ledger_daily` table (maintained by trigger on every entry),
 * so 90 days is a scan of a few thousand rows instead of millions of entries.
 */
export async function financeReport(db: PrismaClient, from: Date, to: Date): Promise<FinanceReport> {
  const fromDay = from.toISOString().slice(0, 10);
  const toDay = to.toISOString().slice(0, 10);
  const totals = (
    await db.$queryRaw<Record<string, bigint | null>[]>`
      SELECT
        -sum(d.amount) FILTER (WHERE a.code LIKE 'org_payable:%' AND d.kind = 'payment_captured') AS ticket_sales,
        -sum(d.amount) FILTER (WHERE a.code = 'service_fees' AND d.kind = 'payment_captured')    AS service_fees,
        -sum(d.amount) FILTER (WHERE a.code = 'refunds_payable' AND d.kind IN ('refund_approved', 'payment_unfulfilled')) AS refunds_approved,
         sum(d.amount) FILTER (WHERE a.code = 'refunds_payable' AND d.kind = 'refund_settled')   AS refunds_settled,
        -sum(d.amount) FILTER (WHERE a.code = 'commission' AND d.kind = 'commission')            AS commission,
         sum(d.amount) FILTER (WHERE a.code LIKE 'org_payable:%' AND d.kind = 'payout')          AS payouts
        FROM ledger_daily d JOIN ledger_accounts a ON a.id = d.account_id
       WHERE d.day BETWEEN ${fromDay}::date AND ${toDay}::date`
  )[0]!;
  const byOrg = await db.$queryRaw<
    { organizer_id: string; name: string; sales: bigint | null; refunds: bigint | null; commission: bigint | null; payouts: bigint | null }[]
  >`
    SELECT a.organizer_id, u.name,
           -sum(d.amount) FILTER (WHERE d.kind = 'payment_captured') AS sales,
            sum(d.amount) FILTER (WHERE d.kind = 'refund_approved')  AS refunds,
            sum(d.amount) FILTER (WHERE d.kind = 'commission')       AS commission,
            sum(d.amount) FILTER (WHERE d.kind = 'payout')           AS payouts
      FROM ledger_daily d
      JOIN ledger_accounts a ON a.id = d.account_id AND a.organizer_id IS NOT NULL
      JOIN users u ON u.id = a.organizer_id
     WHERE d.day BETWEEN ${fromDay}::date AND ${toDay}::date
     GROUP BY a.organizer_id, u.name ORDER BY sales DESC NULLS LAST`;
  const daily = await db.$queryRaw<{ day: Date; sales: bigint | null; fees: bigint | null; refunds: bigint | null }[]>`
    SELECT d.day,
           -sum(d.amount) FILTER (WHERE a.code LIKE 'org_payable:%' AND d.kind = 'payment_captured') AS sales,
           -sum(d.amount) FILTER (WHERE a.code = 'service_fees' AND d.kind = 'payment_captured') AS fees,
           -sum(d.amount) FILTER (WHERE a.code = 'refunds_payable' AND d.kind IN ('refund_approved', 'payment_unfulfilled')) AS refunds
      FROM ledger_daily d JOIN ledger_accounts a ON a.id = d.account_id
     WHERE d.day BETWEEN ${fromDay}::date AND ${toDay}::date
     GROUP BY d.day ORDER BY d.day`;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    totals: {
      ticketSales: toNum(totals.ticket_sales),
      serviceFees: toNum(totals.service_fees),
      refundsApproved: toNum(totals.refunds_approved),
      refundsSettled: toNum(totals.refunds_settled),
      commission: toNum(totals.commission),
      payouts: toNum(totals.payouts),
    },
    byOrganizer: byOrg.map((o) => ({
      organizerId: o.organizer_id,
      name: o.name,
      ticketSales: toNum(o.sales),
      refunds: toNum(o.refunds),
      commission: toNum(o.commission),
      payouts: toNum(o.payouts),
    })),
    daily: daily.map((d) => ({ day: d.day.toISOString().slice(0, 10), ticketSales: toNum(d.sales), serviceFees: toNum(d.fees), refunds: toNum(d.refunds) })),
  };
}

export type LedgerCheck = {
  entriesSum: number;
  entriesCount: number;
  unbalancedTransactions: number;
  accountMismatches: { code: string; balance: number; entriesSum: number }[];
  refundsPayableBalance: number;
  pendingRefunds: number;
  ok: boolean;
};

/** Sum of all entries is zero; every stored balance equals the sum of its entries. */
export async function ledgerChecks(db: PrismaClient): Promise<LedgerCheck> {
  const all = (await db.$queryRaw<{ s: bigint | null; n: bigint }[]>`SELECT sum(amount) AS s, count(*) AS n FROM ledger_entries`)[0]!;
  const unbalanced = (
    await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (SELECT transaction_id FROM ledger_entries GROUP BY transaction_id HAVING sum(amount) <> 0) x`
  )[0]!;
  const mismatches = await db.$queryRaw<{ code: string; balance: bigint; s: bigint | null }[]>`
    SELECT a.code, a.balance, s.s FROM ledger_accounts a
      LEFT JOIN (SELECT account_id, sum(amount) AS s FROM ledger_entries GROUP BY account_id) s ON s.account_id = a.id
     WHERE a.balance <> coalesce(s.s, 0)`;
  const rp = (
    await db.$queryRaw<{ balance: bigint; pending: bigint | null }[]>`
      SELECT (SELECT balance FROM ledger_accounts WHERE code = 'refunds_payable') AS balance,
             (SELECT sum(amount) FROM refunds WHERE status IN ('pending', 'failed')) AS pending`
  )[0]!;
  const entriesSum = toNum(all.s);
  const refundsPayableBalance = -toNum(rp.balance);
  const pendingRefunds = toNum(rp.pending);
  return {
    entriesSum,
    entriesCount: toNum(all.n),
    unbalancedTransactions: toNum(unbalanced.n),
    accountMismatches: mismatches.map((m) => ({ code: m.code, balance: toNum(m.balance), entriesSum: toNum(m.s) })),
    refundsPayableBalance,
    pendingRefunds,
    ok: entriesSum === 0 && toNum(unbalanced.n) === 0 && mismatches.length === 0 && refundsPayableBalance === pendingRefunds,
  };
}
