import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { Server } from 'socket.io';
import { Effects, type EffectSink, JOB_DEFAULTS, loadConfig, QUEUES, type QueueName, ProviderClient, ProviderLimiter } from '@tickets/core';
import { rooms, WS } from '@tickets/shared';


/** Lazily-connected Redis handles shared by queues, the socket adapter and the provider limiter. */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private client: Redis | null = null;
  get(): Redis {
    this.client ??= new Redis(loadConfig().REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: false });
    return this.client;
  }
  duplicate(): Redis {
    return this.get().duplicate();
  }
  async onModuleDestroy(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}

@Injectable()
export class ProviderService {
  private client: ProviderClient | null = null;
  constructor(private readonly redis: RedisService) {}
  get(): ProviderClient {
    const cfg = loadConfig();
    this.client ??= new ProviderClient(cfg.PAYSTUB_INTERNAL_URL, cfg.PAYSTUB_API_KEY, new ProviderLimiter(this.redis.get(), cfg.PROVIDER_RPS));
    return this.client;
  }
}

/**
 * Dispatches side effects after the DB transaction committed: BullMQ jobs (deterministic ids) and
 * Socket.IO emits (through the Redis adapter, so every api copy's clients receive them).
 * Failures here are logged, never surfaced: Postgres already holds the truth and the worker's
 * sweeper re-creates any job that did not make it into Redis.
 */
@Injectable()
export class EffectsService implements EffectSink, OnModuleDestroy {
  private readonly log = new Logger('Effects');
  private readonly queues = new Map<QueueName, Queue>();
  private server: Server | null = null;

  constructor(private readonly redis: RedisService) {}

  attachServer(server: Server): void {
    this.server = server;
  }

  queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.redis.get(), defaultJobOptions: { removeOnComplete: true, removeOnFail: { count: 5000 } } });
      this.queues.set(name, q);
    }
    return q;
  }

  async dispatch(effects: Effects): Promise<void> {
    for (const change of effects.seatChanges) {
      this.server?.to(rooms.event(change.eventId)).emit(WS.seats, change);
    }
    for (const e of effects.emits) this.server?.to(e.room).emit(e.event, e.payload);
    for (const job of effects.jobs) {
      try {
        const delay = job.runAt ? Math.max(0, job.runAt.getTime() - Date.now()) : 0;
        const add = this.queue(job.queue).add(job.name, job.data, { ...JOB_DEFAULTS[job.queue], jobId: job.jobId, delay });
        // never let a Redis outage hang a request: the DB already committed, the sweeper catches up
        await Promise.race([add, new Promise((_, reject) => setTimeout(() => reject(new Error('redis timeout')), 2000))]);
      } catch (err) {
        this.log.warn(`could not enqueue ${job.jobId}: ${(err as Error).message} (sweeper will retry)`);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close().catch(() => undefined)));
  }
}

export { QUEUES };
