import 'reflect-metadata';
import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DelayedError, type Job, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import {
  advanceWaitlist,
  createPrisma,
  Effects,
  expireOrder,
  JOB_DEFAULTS,
  loadConfig,
  payoutEvent,
  ProviderClient,
  ProviderLimiter,
  QUEUES,
  type QueueName,
  runMassCancellation,
  submitRefund,
  SYSTEM,
  withTx,
} from '@tickets/core';
import { Mailer } from './mailer';
import { WorkerSink } from './sink';
import { Sweeper } from './sweeper';

const CONCURRENCY: Record<QueueName, number> = {
  orders: 10,
  waitlist: 2,
  cancellation: 2,
  refunds: 4,
  payouts: 2,
  emails: 5,
  maintenance: 1,
};

/**
 * BullMQ processors. Every handler is idempotent on Postgres state (conditional UPDATEs, unique
 * keys, ledger idempotency keys), so a retry, a duplicate job, or a job re-run after `kill -9`
 * changes nothing twice. Several worker copies can run side by side.
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Worker');
  private readonly cfg = loadConfig();
  private readonly db = createPrisma();
  private readonly redis = new Redis(this.cfg.REDIS_URL, { maxRetriesPerRequest: null });
  private readonly sink = new WorkerSink(this.redis);
  private readonly provider = new ProviderClient(
    this.cfg.PAYSTUB_INTERNAL_URL,
    this.cfg.PAYSTUB_API_KEY,
    new ProviderLimiter(this.redis, this.cfg.PROVIDER_RPS),
  );
  private readonly mailer = new Mailer(this.db, this.cfg);
  private readonly sweeper = new Sweeper(this.db, this.redis, this.sink, this.provider);
  private workers: Worker[] = [];

  async onApplicationBootstrap(): Promise<void> {
    for (const name of Object.values(QUEUES)) {
      const w = new Worker(name, (job, token) => this.process(name, job, token), {
        connection: this.redis.duplicate(),
        concurrency: CONCURRENCY[name],
        lockDuration: 60_000,
        stalledInterval: 15_000,
        maxStalledCount: 5,
      });
      w.on('failed', (job, err) => void this.onFailed(name, job, err));
      w.on('error', (err) => this.log.warn(`${name}: ${err.message}`));
      this.workers.push(w);
    }
    this.sweeper.start();
    this.log.log(`worker ${this.cfg.INSTANCE_ID} started (${this.workers.length} queues)`);
  }

  private async process(queue: QueueName, job: Job, token?: string): Promise<unknown> {
    const d = this.cfg.durations;
    const data = job.data as Record<string, string>;
    switch (job.name) {
      case 'order-expiry': {
        const fx = new Effects();
        const done = await withTx(this.db, (tx) => expireOrder(tx, fx, data.orderId!, SYSTEM, d));
        await this.sink.dispatch(fx);
        if (!done) {
          // the job may fire a little before the DB clock says so — re-delay instead of losing it
          const left = (
            await this.db.$queryRaw<{ ms: number | null }[]>`
              SELECT (extract(epoch FROM hold_expires_at - now()) * 1000)::int AS ms FROM orders
               WHERE id = ${data.orderId}::uuid AND status IN ('holding', 'awaiting_payment')`
          )[0];
          if (left?.ms != null && left.ms > 0 && token) {
            await job.moveToDelayed(Date.now() + left.ms + 250, token);
            throw new DelayedError();
          }
        }
        return { expired: done };
      }
      case 'waitlist-next':
      case 'waitlist-offer-expiry': {
        const fx = new Effects();
        await withTx(this.db, (tx) => advanceWaitlist(tx, fx, data.eventId!, d));
        await this.sink.dispatch(fx);
        return 'ok';
      }
      case 'mass-cancel':
        return runMassCancellation(this.db, this.sink, data.eventId!, {
          onProgress: (p) => job.updateProgress({ refunded: p.refunded, total: p.total }),
        });
      case 'refund-send':
        return submitRefund(this.db, this.provider, this.sink, data.refundId!, this.cfg.PAYSTUB_WEBHOOK_URL);
      case 'payout':
        return withTx(this.db, (tx) => payoutEvent(tx, data.eventId!, d));
      case 'email-send':
        return this.mailer.send(data.emailId!);
      default:
        throw new Error(`unknown job ${queue}/${job.name}`);
    }
  }

  /** Exhausted retries are persisted in Postgres (visible to finance, survive Redis loss). */
  private async onFailed(queue: QueueName, job: Job | undefined, err: Error): Promise<void> {
    if (!job) return;
    const max = job.opts.attempts ?? JOB_DEFAULTS[queue].attempts;
    this.log.warn(`${queue}/${job.name} ${job.id} attempt ${job.attemptsMade}/${max}: ${err.message}`);
    if (job.attemptsMade < max) return;
    try {
      await this.db.$executeRaw`
        INSERT INTO job_failures (queue, job_name, job_id, data, error, attempts)
        VALUES (${queue}, ${job.name}, ${job.id ?? ''}, ${JSON.stringify(job.data)}::jsonb, ${err.message.slice(0, 2000)}, ${job.attemptsMade})`;
      if (job.name === 'email-send') await this.mailer.markFailed((job.data as { emailId: string }).emailId, err.message);
    } catch (e) {
      this.log.error(`could not persist failure: ${(e as Error).message}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.sweeper.stop();
    await Promise.all(this.workers.map((w) => w.close().catch(() => undefined)));
    await this.sink.close();
    await this.db.$disconnect();
    this.redis.disconnect();
  }
}

@Module({ providers: [WorkerService] })
class WorkerModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn', 'log'] });
  app.enableShutdownHooks();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
