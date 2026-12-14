import type { PrismaClient } from '@prisma/client';
import type { RuleDurations } from '@tickets/shared';
import { withTx } from './db';
import { Effects, type EffectSink } from './effects';
import { processPaymentFailed, processPaymentSucceeded } from './payments';
import { parseRefundProviderKey, refundProviderKey, withProviderRetry, type ProviderClient, type WebhookPayload } from './provider';
import { failRefund, settleRefund } from './refunds';

/**
 * Applies one provider notification. Safe under duplicates, delays and reordering:
 * every handler is a conditional state transition on a locked row.
 */
export async function applyWebhook(db: PrismaClient, sink: EffectSink, payload: WebhookPayload, d: RuleDurations): Promise<string> {
  const fresh = await db.$executeRaw`
    INSERT INTO webhook_events (provider_event_id, type, payload) VALUES (${payload.id}, ${payload.type}, ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT (provider_event_id) DO NOTHING`;
  const effects = new Effects();
  let result = 'noop';
  const paymentId = payload.data.merchantRef;
  if (payload.type === 'payment.succeeded') {
    result = await withTx(db, (tx) => processPaymentSucceeded(tx, effects, paymentId, d));
  } else if (payload.type === 'payment.failed') {
    result = await withTx(db, (tx) => processPaymentFailed(tx, effects, paymentId));
  } else if (payload.type === 'refund.succeeded' && payload.data.refundIdempotencyKey) {
    const { refundId } = parseRefundProviderKey(payload.data.refundIdempotencyKey);
    result = (await withTx(db, (tx) => settleRefund(tx, effects, refundId, payload.data.refundId ?? null))) ? 'settled' : 'noop';
    if (result === 'settled') await resolveIssues(db, refundId); // e.g. a refused refund that a retry has now completed
  } else if (payload.type === 'refund.failed' && payload.data.refundIdempotencyKey) {
    const { refundId, round } = parseRefundProviderKey(payload.data.refundIdempotencyKey);
    const reason = payload.data.failureReason ?? 'refused by the payment provider';
    const failed = await withTx(db, (tx) => failRefund(tx, effects, refundId, round, payload.data.refundId ?? null, reason));
    if (failed) await recordIssue(db, 'refund_failed', refundId, 'failed', 'failed', reason);
    result = failed ? 'refund_failed' : 'noop';
  }
  await db.$executeRaw`UPDATE webhook_events SET processed_at = now() WHERE provider_event_id = ${payload.id}`;
  await sink.dispatch(effects);
  return fresh === 0 ? `duplicate:${result}` : result;
}

/**
 * Sends a pending refund to the provider. The idempotency key is our refund id (plus the round after a
 * refused attempt was retried by finance), so retries within a round never duplicate.
 */
export async function submitRefund(
  db: PrismaClient,
  provider: ProviderClient,
  sink: EffectSink,
  refundId: string,
  callbackUrl: string,
): Promise<'noop' | 'submitted' | 'settled'> {
  const r = (
    await db.$queryRaw<{ id: string; status: string; amount: number; provider_round: number; provider_payment_id: string | null }[]>`
      SELECT r.id, r.status::text, r.amount, r.provider_round, p.provider_payment_id
        FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.id = ${refundId}::uuid`
  )[0];
  if (!r || r.status !== 'pending') return 'noop';
  if (!r.provider_payment_id) throw new Error(`payment of refund ${refundId} has no provider id yet`);
  await db.$executeRaw`UPDATE refunds SET attempts = attempts + 1, updated_at = now() WHERE id = ${refundId}::uuid`;
  try {
    const res = await provider.createRefund(
      { paymentId: r.provider_payment_id, amount: r.amount, callbackUrl },
      refundProviderKey(refundId, r.provider_round),
    );
    await db.$executeRaw`
      UPDATE refunds SET provider_refund_id = ${res.id}, last_error = NULL, updated_at = now()
       WHERE id = ${refundId}::uuid AND provider_round = ${r.provider_round}`;
    if (res.status === 'succeeded') {
      const effects = new Effects();
      if (await withTx(db, (tx) => settleRefund(tx, effects, refundId, res.id))) await resolveIssues(db, refundId);
      await sink.dispatch(effects);
      return 'settled';
    }
    if (res.status === 'failed') {
      // this round was already refused (a repeated call got the provider's stored answer)
      const effects = new Effects();
      const reason = 'refused by the payment provider';
      if (await withTx(db, (tx) => failRefund(tx, effects, refundId, r.provider_round, res.id, reason))) {
        await recordIssue(db, 'refund_failed', refundId, 'failed', 'failed', reason);
      }
      await sink.dispatch(effects);
      return 'noop';
    }
    return 'submitted';
  } catch (err) {
    await db.$executeRaw`UPDATE refunds SET last_error = ${(err as Error).message.slice(0, 500)} WHERE id = ${refundId}::uuid`;
    throw err;
  }
}

async function getCursor(db: PrismaClient, key: string): Promise<string> {
  const row = (await db.$queryRaw<{ value: { at: string } }[]>`SELECT value FROM system_state WHERE key = ${key}`)[0];
  return row?.value.at ?? new Date(Date.now() - 24 * 3600 * 1000).toISOString();
}
async function setCursor(db: PrismaClient, key: string, at: string): Promise<void> {
  await db.$executeRaw`
    INSERT INTO system_state (key, value) VALUES (${key}, ${JSON.stringify({ at })}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

async function recordIssue(db: PrismaClient, kind: string, entityId: string, local: string, provider: string, detail: string): Promise<void> {
  await db.$executeRaw`
    INSERT INTO reconciliation_issues (kind, entity_id, local_status, provider_status, detail)
    SELECT ${kind}, ${entityId}, ${local}, ${provider}, ${detail}
     WHERE NOT EXISTS (SELECT 1 FROM reconciliation_issues WHERE kind = ${kind} AND entity_id = ${entityId} AND resolved_at IS NULL)`;
}
async function resolveIssues(db: PrismaClient, entityId: string): Promise<void> {
  await db.$executeRaw`UPDATE reconciliation_issues SET resolved_at = now() WHERE entity_id = ${entityId} AND resolved_at IS NULL`;
}

/**
 * Runs every minute. Finds operations whose webhook never arrived (or arrived wrong) by asking
 * the provider, applies the provider's truth, and records what cannot be fixed automatically.
 */
export async function reconcileWithProvider(
  db: PrismaClient,
  provider: ProviderClient,
  sink: EffectSink,
  d: RuleDurations,
  opts: { staleSeconds?: number } = {},
): Promise<{ checked: number; fixed: number; issues: number; failed: number }> {
  const stale = opts.staleSeconds ?? 30;
  let checked = 0;
  let fixed = 0;
  let failed = 0;
  const effects = new Effects();
  // One item at a time: a provider 503/429 is retried with backoff, and an item that still fails is
  // skipped until the next pass instead of aborting the whole pass (chaos mode fails every 10th call).
  const each = async <T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> => {
    for (const item of items) {
      try {
        await fn(item);
      } catch {
        failed++;
      }
    }
  };

  // 1) payments still pending (or failed recently — maybe a bogus out-of-order "failed") → ask the provider
  const payments = await db.$queryRaw<{ id: string; provider_payment_id: string; status: string }[]>`
    SELECT id, provider_payment_id, status::text FROM payments
     WHERE provider_payment_id IS NOT NULL AND processed_at IS NULL
       AND ((status = 'pending' AND created_at < now() - make_interval(secs => ${stale}))
         OR (status = 'failed' AND updated_at > now() - interval '2 hours'))
     ORDER BY created_at LIMIT 300`;
  await each(payments, async (p) => {
    checked++;
    const remote = await withProviderRetry(() => provider.getPayment(p.provider_payment_id));
    if (remote.status === 'succeeded') {
      await withTx(db, (tx) => processPaymentSucceeded(tx, effects, p.id, d));
      fixed++;
    } else if (remote.status === 'failed' && p.status === 'pending') {
      await withTx(db, (tx) => processPaymentFailed(tx, effects, p.id));
      fixed++;
    }
    await resolveIssues(db, p.id);
  });

  // 2) refunds submitted but not confirmed
  const refunds = await db.$queryRaw<{ id: string; provider_refund_id: string; provider_round: number }[]>`
    SELECT id, provider_refund_id, provider_round FROM refunds
     WHERE status = 'pending' AND provider_refund_id IS NOT NULL AND updated_at < now() - make_interval(secs => ${stale})
     ORDER BY updated_at LIMIT 600`;
  await each(refunds, async (r) => {
    checked++;
    const remote = await withProviderRetry(() => provider.getRefund(r.provider_refund_id));
    if (remote.status === 'succeeded') {
      if (await withTx(db, (tx) => settleRefund(tx, effects, r.id, r.provider_refund_id))) fixed++;
      await resolveIssues(db, r.id);
    } else if (remote.status === 'failed') {
      // the refund.failed notice never arrived: apply the provider's answer
      const reason = 'refused by the payment provider';
      if (await withTx(db, (tx) => failRefund(tx, effects, r.id, r.provider_round, r.provider_refund_id, reason))) {
        fixed++;
        await recordIssue(db, 'refund_failed', r.id, 'failed', 'failed', reason);
      }
    }
  });

  // 3) provider-side changes since the last cursor: compare with our records
  const since = await getCursor(db, 'reconcile:payments');
  const remotePayments = await withProviderRetry(() => provider.listPayments(since));
  let maxAt = since;
  for (const rp of remotePayments.items as (typeof remotePayments.items[number] & { merchantRef?: string; updatedAt?: string })[]) {
    checked++;
    if (rp.updatedAt && rp.updatedAt > maxAt) maxAt = rp.updatedAt;
    const local = (
      await db.$queryRaw<{ id: string; status: string; processed_at: Date | null; created_at: Date }[]>`
        SELECT id, status::text, processed_at, created_at FROM payments WHERE id::text = ${rp.merchantRef ?? ''}`
    )[0];
    if (!local) {
      await recordIssue(db, 'payment_unknown_locally', rp.id, 'missing', rp.status, `provider payment ${rp.id} has no local record`);
      continue;
    }
    if (rp.status === 'succeeded' && !local.processed_at) {
      await db.$executeRaw`UPDATE payments SET provider_payment_id = coalesce(provider_payment_id, ${rp.id}) WHERE id = ${local.id}::uuid`;
      await withTx(db, (tx) => processPaymentSucceeded(tx, effects, local.id, d));
      fixed++;
    } else if (rp.status !== 'succeeded' && local.status === 'succeeded') {
      await recordIssue(db, 'payment_status_mismatch', local.id, local.status, rp.status, 'succeeded locally but not at provider');
    } else {
      await resolveIssues(db, local.id);
    }
  }
  if (remotePayments.items.length > 0) await setCursor(db, 'reconcile:payments', maxAt);

  // 4) anything older than 10 minutes still pending is listed for finance; a listed refund that has
  //    completed since (by webhook or by step 2) leaves the list
  await db.$executeRaw`
    UPDATE reconciliation_issues i SET resolved_at = now()
      FROM refunds r
     WHERE i.resolved_at IS NULL AND i.entity_id = r.id::text
       AND ((i.kind = 'refund_stuck' AND r.status <> 'pending') OR (i.kind = 'refund_failed' AND r.status = 'succeeded'))`;
  const stuck = await db.$queryRaw<{ id: string; kind: string }[]>`
    SELECT id::text, 'refund_stuck' AS kind FROM refunds WHERE status = 'pending' AND created_at < now() - interval '10 minutes'
    LIMIT 500`;
  for (const s of stuck) await recordIssue(db, s.kind, s.id, 'pending', 'unknown', 'operation pending for too long');

  await sink.dispatch(effects);
  const issues = Number(
    (await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reconciliation_issues WHERE resolved_at IS NULL`)[0]?.n ?? 0,
  );
  return { checked, fixed, issues, failed };
}
