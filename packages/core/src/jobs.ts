import type { PrismaClient } from '@prisma/client';
import { Effects, QUEUES, jobIds } from './effects';

export const JOB_KINDS = ['refund', 'email', 'cancellation', 'payout', 'failure'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * Finance "retry": resets the DB-side attempt state and enqueues a fresh job (new job id, because a
 * permanently failed job keeps its id in Redis). Handlers are idempotent on DB state → no duplicates.
 */
export async function retryJob(db: PrismaClient, kind: JobKind, id: string): Promise<Effects> {
  const fx = new Effects();
  const suffix = `_retry${Date.now()}`;
  if (kind === 'refund') {
    // a pending refund is simply re-sent (same provider key); one the provider refused starts a new
    // round with a new provider key — the amount is still owed in refunds_payable, the ledger is untouched
    const n = await db.$executeRaw`
      UPDATE refunds
         SET status = 'pending',
             provider_round = provider_round + CASE WHEN status = 'failed' THEN 1 ELSE 0 END,
             provider_refund_id = CASE WHEN status = 'failed' THEN NULL ELSE provider_refund_id END,
             failed_at = NULL, last_error = NULL, updated_at = now()
       WHERE id::text = ${id} AND status IN ('pending', 'failed')`;
    if (n > 0) fx.job({ queue: QUEUES.refunds, name: 'refund-send', data: { refundId: id }, jobId: jobIds.refund(id) + suffix });
  } else if (kind === 'email') {
    const n = await db.$executeRaw`
      UPDATE emails SET status = 'pending', attempts = 0, last_error = NULL WHERE id::text = ${id} AND status IN ('failed', 'pending', 'sending')`;
    if (n > 0) fx.job({ queue: QUEUES.emails, name: 'email-send', data: { emailId: id }, jobId: jobIds.email(id) + suffix });
  } else if (kind === 'cancellation') {
    fx.job({ queue: QUEUES.cancellation, name: 'mass-cancel', data: { eventId: id }, jobId: jobIds.massCancel(id) + suffix });
  } else if (kind === 'payout') {
    fx.job({ queue: QUEUES.payouts, name: 'payout', data: { eventId: id }, jobId: jobIds.payout(id) + suffix });
  } else {
    const f = (
      await db.$queryRaw<{ queue: string; job_name: string; job_id: string; data: Record<string, unknown> }[]>`
        UPDATE job_failures SET resolved_at = now() WHERE id::text = ${id} AND resolved_at IS NULL RETURNING queue, job_name, job_id, data`
    )[0];
    if (f) fx.job({ queue: f.queue as never, name: f.job_name, data: f.data, jobId: f.job_id + suffix });
  }
  if (kind !== 'failure') {
    await db.$executeRaw`UPDATE job_failures SET resolved_at = now() WHERE resolved_at IS NULL AND data::text LIKE ${'%' + id + '%'}`;
  }
  return fx;
}
