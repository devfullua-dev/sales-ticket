import { Logger } from '@nestjs/common';
import { Emitter } from '@socket.io/redis-emitter';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { Effects, type EffectSink, JOB_DEFAULTS, type QueueName } from '@tickets/core';
import { rooms, WS } from '@tickets/shared';

/**
 * Worker-side effect dispatcher: BullMQ jobs + Socket.IO broadcasts through the Redis emitter
 * (reaches clients of every api copy without the worker running a socket server).
 */
export class WorkerSink implements EffectSink {
  private readonly log = new Logger('Sink');
  private readonly queues = new Map<QueueName, Queue>();
  private readonly emitter: Emitter;

  constructor(private readonly redis: Redis) {
    this.emitter = new Emitter(redis);
  }

  queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.redis });
      this.queues.set(name, q);
    }
    return q;
  }

  async dispatch(effects: Effects): Promise<void> {
    try {
      for (const c of effects.seatChanges) this.emitter.to(rooms.event(c.eventId)).emit(WS.seats, c);
      for (const e of effects.emits) this.emitter.to(e.room).emit(e.event, e.payload);
    } catch (err) {
      this.log.warn(`emit failed: ${(err as Error).message}`);
    }
    for (const job of effects.jobs) {
      try {
        const delay = job.runAt ? Math.max(0, job.runAt.getTime() - Date.now()) : 0;
        await this.queue(job.queue).add(job.name, job.data, { ...JOB_DEFAULTS[job.queue], jobId: job.jobId, delay });
      } catch (err) {
        this.log.warn(`could not enqueue ${job.jobId}: ${(err as Error).message} (sweeper will retry)`);
      }
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close().catch(() => undefined)));
  }
}
