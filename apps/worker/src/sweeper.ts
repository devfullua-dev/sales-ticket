import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  admitTick,
  advanceWaitlist,
  Effects,
  expireOrder,
  finishEvents,
  jobIds,
  loadConfig,
  notifyQueueUsers,
  payoutEvent,
  type PrismaClient,
  type ProviderClient,
  QUEUES,
  reconcileWithProvider,
  SYSTEM,
  withTx,
} from '@tickets/core';
import type { WorkerSink } from './sink';

const REDIS_MARKER = 'tickets:redis-marker';

/**
 * Postgres-driven maintenance. It never trusts Redis to remember anything: every pass re-derives
 * the needed work from DB state, so after `kill -9` of a worker or `FLUSHALL` in Redis nothing is
 * lost — overdue holds expire, waitlist offers move on, refunds/e-mails/cancellations are re-queued
 * (deterministic job ids → no duplicates) and payouts happen exactly once.
 *
 * With several worker copies each pass runs on one of them: `pg_try_advisory_lock` on a dedicated
 * session; the others skip that tick.
 */
export class Sweeper {
  private readonly log = new Logger('Sweeper');
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<string>();

  constructor(
    private readonly db: PrismaClient,
    private readonly redis: Redis,
    private readonly sink: WorkerSink,
    private readonly provider: ProviderClient,
  ) {}

  start(): void {
    const every = (name: string, ms: number, fn: () => Promise<void>) => {
      const tick = () => void this.exclusive(name, fn);
      this.timers.push(setInterval(tick, ms));
      setTimeout(tick, 500);
    };
    every('admit', 2_000, () => this.admitQueues());
    every('sweep', 5_000, () => this.sweep());
    every('reconcile', 60_000, () => this.reconcile());
    every('redis-watch', 3_000, () => this.watchRedis());
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
  }

  /** Runs fn under a cluster-wide Postgres advisory lock (held in one transaction). */
  private async exclusive(name: string, fn: () => Promise<void>): Promise<void> {
    if (this.running.has(name)) return;
    this.running.add(name);
    try {
      // The lock lives in a transaction that stays open while fn works on other pooled connections:
      // it is released on commit, or by Postgres when a killed worker's connection drops.
      await this.db.$transaction(
        async (tx) => {
          const got = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${'sweeper:' + name}, 0)) AS ok`;
          if (got[0]?.ok) await fn();
        },
        { timeout: 5 * 60_000, maxWait: 10_000 },
      );
    } catch (err) {
      this.log.error(`${name} failed: ${(err as Error).message}`);
    } finally {
      this.running.delete(name);
    }
  }

  /** Detects a Redis wipe (FLUSHALL / restart without persistence) and immediately rebuilds queues. */
  private async watchRedis(): Promise<void> {
    const marker = await this.redis.get(REDIS_MARKER);
    if (marker) return;
    await this.redis.set(REDIS_MARKER, new Date().toISOString());
    this.log.warn('Redis marker missing — Redis data was lost or this is a fresh start; re-deriving jobs from Postgres');
    await this.db.$executeRaw`
      INSERT INTO system_state (key, value) VALUES ('redis_recovered_at', ${JSON.stringify({ at: new Date().toISOString() })}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await this.sweep();
  }

  private async admitQueues(): Promise<void> {
    const d = loadConfig().durations;
    const events = await this.db.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT q.event_id AS id FROM queue_entries q JOIN events e ON e.id = q.event_id
       WHERE e.queue_engaged AND q.status IN ('waiting', 'admitted') LIMIT 200`;
    for (const { id } of events) {
      const fx = new Effects();
      await withTx(this.db, async (tx) => {
        const admitted = await admitTick(tx, id, d);
        if (admitted.length > 0) await notifyQueueUsers(tx, fx, id, admitted, d);
      });
      await this.sink.dispatch(fx);
    }
  }

  async sweep(): Promise<void> {
    const d = loadConfig().durations;

    // 1) holds whose time passed (DB clock): expire directly, no Redis needed
    const overdue = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM orders WHERE status IN ('holding', 'awaiting_payment') AND hold_expires_at <= now() - interval '2 seconds'
       ORDER BY hold_expires_at LIMIT 1000`;
    for (const { id } of overdue) {
      const fx = new Effects();
      await withTx(this.db, (tx) => expireOrder(tx, fx, id, SYSTEM, d));
      await this.sink.dispatch(fx);
    }

    // 2) waitlist: expired offers / reserved seats with nobody holding them
    const wl = await this.db.$queryRaw<{ event_id: string }[]>`
      SELECT DISTINCT event_id FROM waitlist_entries WHERE status = 'offered' AND offer_expires_at <= now()
      UNION
      SELECT DISTINCT s.event_id FROM event_seats s
       WHERE s.reserved_for_waitlist AND s.state = 'free' AND (s.hold_order_id IS NULL OR s.hold_expires_at <= now())
         AND NOT EXISTS (SELECT 1 FROM waitlist_entries w WHERE w.event_id = s.event_id AND w.status = 'offered')
      LIMIT 200`;
    for (const { event_id } of wl) {
      const fx = new Effects();
      await withTx(this.db, (tx) => advanceWaitlist(tx, fx, event_id, d));
      await this.sink.dispatch(fx);
    }

    // 3) work that lives in queues: re-enqueue from DB state (same job ids → no duplicates)
    const fx = new Effects();
    const refunds = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM refunds WHERE status = 'pending' AND provider_refund_id IS NULL AND updated_at < now() - interval '20 seconds'
       ORDER BY created_at LIMIT 2000`;
    for (const r of refunds) fx.job({ queue: QUEUES.refunds, name: 'refund-send', data: { refundId: r.id }, jobId: jobIds.refund(r.id) });
    const emails = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM emails
       WHERE (status = 'pending' AND created_at < now() - interval '20 seconds')
          OR (status = 'sending' AND locked_at < now() - interval '60 seconds')
       ORDER BY created_at LIMIT 2000`;
    for (const e of emails) fx.job({ queue: QUEUES.emails, name: 'email-send', data: { emailId: e.id }, jobId: jobIds.email(e.id) });
    const cancels = await this.db.$queryRaw<{ event_id: string }[]>`
      SELECT event_id FROM cancellations WHERE status = 'running' AND coalesce(heartbeat_at, started_at) < now() - interval '20 seconds'`;
    for (const c of cancels) {
      fx.job({ queue: QUEUES.cancellation, name: 'mass-cancel', data: { eventId: c.event_id }, jobId: jobIds.massCancel(c.event_id) });
    }
    await this.sink.dispatch(fx);

    // 4) finished shows and payouts (exactly once by status transition + ledger idempotency keys)
    await withTx(this.db, (tx) => finishEvents(tx));
    const due = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM events WHERE status = 'finished' AND starts_at + make_interval(secs => ${d.payoutDelaySeconds}) <= now() LIMIT 100`;
    for (const { id } of due) {
      const r = await withTx(this.db, (tx) => payoutEvent(tx, id, d));
      if (r === 'paid') this.log.log(`payout done for event ${id}`);
    }
  }

  private async reconcile(): Promise<void> {
    const r = await reconcileWithProvider(this.db, this.provider, this.sink, loadConfig().durations);
    if (r.fixed > 0 || r.issues > 0 || r.failed > 0) this.log.log(`reconcile: checked ${r.checked}, fixed ${r.fixed}, issues ${r.issues}, skipped ${r.failed}`);
  }
}
