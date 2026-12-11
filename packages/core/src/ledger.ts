import type { Tx } from './db';

/** Accounts. Debit = positive amount, credit = negative. Every transaction sums to zero. */
export const ACCOUNTS = {
  providerCash: 'provider_cash',
  refundsPayable: 'refunds_payable',
  serviceFees: 'service_fees',
  commission: 'commission',
  organizerPayable: (organizerId: string) => `org_payable:${organizerId}`,
} as const;

export const LEDGER_KINDS = [
  'payment_captured',
  'payment_unfulfilled',
  'refund_approved',
  'refund_settled',
  'commission',
  'payout',
] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export type LedgerLine = { account: string; amount: number };

export type PostLedgerInput = {
  kind: LedgerKind;
  /** Unique per business operation: re-posting with the same key is a no-op. */
  idempotencyKey: string;
  lines: LedgerLine[];
  orderId?: string | null;
  refundId?: string | null;
  eventId?: string | null;
  organizerId?: string | null;
  memo?: string;
};

const accountCache = new Map<string, number>();

/** Resolves (creating on first use) an account without locking its row. */
async function accountId(tx: Tx, code: string, organizerId: string | null): Promise<number> {
  const cached = accountCache.get(code);
  if (cached !== undefined) return cached;
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM ledger_accounts WHERE code = ${code}`;
  if (rows.length > 0) {
    // committed row → safe to cache (an account created inside a rolled-back tx must not be cached)
    accountCache.set(code, rows[0]!.id);
    return rows[0]!.id;
  }
  await tx.$executeRaw`
    INSERT INTO ledger_accounts (code, kind, organizer_id)
    VALUES (${code}, 'liability', ${organizerId}::uuid)
    ON CONFLICT (code) DO NOTHING`;
  const created = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM ledger_accounts WHERE code = ${code}`;
  return created[0]!.id;
}

/** Tests recreate the database between suites. */
export function clearLedgerCache(): void {
  accountCache.clear();
}

/**
 * Posts a balanced double-entry transaction. Balance is also enforced by a deferred
 * constraint trigger in Postgres; account balances and daily aggregates are maintained by trigger.
 * Returns false when the operation was already posted (idempotent replay).
 */
export async function postLedger(tx: Tx, input: PostLedgerInput): Promise<boolean> {
  const lines = input.lines.filter((l) => l.amount !== 0);
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  if (sum !== 0) throw new Error(`Unbalanced ledger transaction ${input.kind}: ${sum}`);
  if (lines.some((l) => !Number.isSafeInteger(l.amount))) throw new Error('Ledger amounts must be integers');
  if (lines.length === 0) return false;

  const inserted = await tx.$queryRaw<{ id: bigint }[]>`
    INSERT INTO ledger_transactions (kind, idempotency_key, order_id, refund_id, event_id, organizer_id, memo)
    VALUES (${input.kind}, ${input.idempotencyKey}, ${input.orderId ?? null}::uuid, ${input.refundId ?? null}::uuid,
            ${input.eventId ?? null}::uuid, ${input.organizerId ?? null}::uuid, ${input.memo ?? null})
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id`;
  const txId = inserted[0]?.id;
  if (txId === undefined) return false;

  const resolved: { accountId: number; amount: number }[] = [];
  for (const line of lines) {
    const orgId = line.account.startsWith('org_payable:') ? line.account.slice('org_payable:'.length) : null;
    resolved.push({ accountId: await accountId(tx, line.account, orgId), amount: line.amount });
  }
  // Consistent lock order on account rows (balance trigger) avoids deadlocks.
  resolved.sort((a, b) => a.accountId - b.accountId);
  for (const line of resolved) {
    await tx.$executeRaw`
      INSERT INTO ledger_entries (transaction_id, account_id, amount, kind)
      VALUES (${txId}, ${line.accountId}, ${line.amount}, ${input.kind})`;
  }
  return true;
}
