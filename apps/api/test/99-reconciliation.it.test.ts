import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { http, ledgerSum, makeUser, startStack, type Stack } from './harness';

/** Acceptance 18: after every other suite ran on this database, the books still balance. */
describe('reconciliation after all checks', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('ledger sums to zero and the finance reconciliation finds no discrepancies', async () => {
    expect(await ledgerSum(s.db)).toBe(0);
    const fin = await makeUser(s.db, 'finance');
    type Rec = { ledger: { entriesSum: number; unbalancedTransactions: number; accountMismatches: unknown[]; ok: boolean }; issues: unknown[] };
    const r = await http<Rec>('GET', '/api/finance/reconciliation', { token: fin.token });
    expect(r.status).toBe(200);
    expect(r.body.ledger.entriesSum).toBe(0);
    expect(r.body.ledger.unbalancedTransactions).toBe(0);
    expect(r.body.ledger.accountMismatches).toEqual([]);
    expect(r.body.ledger.ok).toBe(true);
    expect(r.body.issues).toEqual([]);
  });
});
