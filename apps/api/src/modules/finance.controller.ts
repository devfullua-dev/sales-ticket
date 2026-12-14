import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AppError, financeReport, JOB_KINDS, ledgerChecks, manualRefund, retryJob } from '@tickets/core';
import { IdParam, ManualRefundInput, PeriodQuery, RetryJobInput } from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { Idempotent } from '../http/idempotency';
import { FinanceReportOut, JobsOut, ReconciliationOut, RefundOut, RetryOut } from '../http/schemas';
import { ApiZodBody, ApiZodQuery, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';
import { QUEUES } from '../infra/effects.service';

/** Finance: money only. No endpoint here changes events. */
@ApiTags('finance')
@ApiErrors()
@Roles('finance')
@Controller('finance')
export class FinanceController {
  constructor(private readonly domain: DomainService) {}

  @Get('report')
  @ApiZodQuery(PeriodQuery)
  @ApiZodResponse('FinanceReportOut', FinanceReportOut)
  async report(@Query(new ZodPipe(PeriodQuery)) q: z.infer<typeof PeriodQuery>) {
    const started = performance.now();
    const r = await financeReport(this.domain.prisma, q.from, q.to);
    return { ...r, tookMs: Math.round(performance.now() - started) };
  }

  @Get('reconciliation')
  @ApiZodResponse('ReconciliationOut', ReconciliationOut)
  async reconciliation() {
    const ledger = await ledgerChecks(this.domain.prisma);
    const issues = await this.domain.prisma.$queryRaw<
      { id: bigint; kind: string; entity_id: string; local_status: string; provider_status: string; detail: string | null; detected_at: Date }[]
    >`SELECT * FROM reconciliation_issues WHERE resolved_at IS NULL ORDER BY detected_at DESC LIMIT 500`;
    return {
      ledger,
      issues: issues.map((i) => ({
        id: i.id.toString(),
        kind: i.kind,
        entityId: i.entity_id,
        localStatus: i.local_status,
        providerStatus: i.provider_status,
        detail: i.detail,
        detectedAt: i.detected_at.toISOString(),
      })),
    };
  }

  @Post('orders/:id/refund')
  @HttpCode(200)
  @Idempotent()
  @ApiZodBody('ManualRefundInput', ManualRefundInput)
  @ApiZodResponse('RefundOut', RefundOut)
  async refund(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(ManualRefundInput)) body: z.infer<typeof ManualRefundInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.domain.run((tx, fx) => manualRefund(tx, fx, user.id, id, body));
  }

  /** Failed jobs (persisted in Postgres — survive Redis loss) and operations stuck in a pending state. */
  @Get('jobs')
  @ApiZodResponse('JobsOut', JobsOut)
  async jobs() {
    const db = this.domain.prisma;
    const failures = await db.$queryRaw<{ id: bigint; queue: string; job_name: string; job_id: string; error: string; attempts: number; failed_at: Date }[]>`
      SELECT id, queue, job_name, job_id, error, attempts, failed_at FROM job_failures WHERE resolved_at IS NULL ORDER BY failed_at DESC LIMIT 200`;
    const stuck = await db.$queryRaw<{ kind: string; id: string; status: string; since: Date; detail: string | null }[]>`
      SELECT 'refund' AS kind, id::text, status::text, updated_at AS since, last_error AS detail FROM refunds
       WHERE status = 'failed' OR (status = 'pending' AND updated_at < now() - interval '2 minutes')
      UNION ALL
      SELECT 'email', id::text, status::text, created_at, last_error FROM emails
       WHERE status IN ('pending', 'sending', 'failed') AND created_at < now() - interval '2 minutes'
      UNION ALL
      SELECT 'cancellation', event_id::text, status::text, coalesce(heartbeat_at, started_at), refunded_count || '/' || total_orders
        FROM cancellations WHERE status = 'running' AND coalesce(heartbeat_at, started_at) < now() - interval '2 minutes'
      UNION ALL
      SELECT 'payout', id::text, status::text, starts_at, NULL FROM events
       WHERE status = 'finished' AND starts_at < now() - interval '3 days 1 hour'
      ORDER BY since LIMIT 300`;
    const queues = [];
    for (const name of Object.values(QUEUES)) {
      try {
        const counts = await Promise.race([
          this.domain.effects.queue(name).getJobCounts('waiting', 'active', 'delayed', 'failed'),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
        ]);
        queues.push({ name, waiting: counts.waiting ?? 0, active: counts.active ?? 0, delayed: counts.delayed ?? 0, failed: counts.failed ?? 0 });
      } catch {
        queues.push({ name, waiting: -1, active: -1, delayed: -1, failed: -1 });
      }
    }
    return {
      failures: failures.map((f) => ({
        id: f.id.toString(),
        queue: f.queue,
        jobName: f.job_name,
        jobId: f.job_id,
        error: f.error,
        attempts: f.attempts,
        failedAt: f.failed_at.toISOString(),
      })),
      stuck: stuck.map((s) => ({ ...s, since: s.since.toISOString() })),
      queues,
    };
  }

  /** Re-runs a job. Handlers are idempotent on DB state, so a retry never duplicates money or e-mails. */
  @Post('jobs/retry')
  @HttpCode(200)
  @ApiZodBody('RetryJobInput', RetryJobInput)
  @ApiZodResponse('RetryOut', RetryOut)
  async retry(@Body(new ZodPipe(RetryJobInput)) body: z.infer<typeof RetryJobInput>) {
    if (!(JOB_KINDS as readonly string[]).includes(body.kind)) {
      throw new AppError('VALIDATION_ERROR', 400, 'Unknown job kind', { fields: { kind: `one of ${JOB_KINDS.join(', ')}` } });
    }
    const fx = await retryJob(this.domain.prisma, body.kind as (typeof JOB_KINDS)[number], body.id);
    await this.domain.effects.dispatch(fx);
    return { requeued: fx.jobs.length > 0 };
  }
}
