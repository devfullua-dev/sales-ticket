import type { SeatChange } from '@tickets/shared';

/** BullMQ queues. Job ids are deterministic so re-enqueueing (sweeper, retries) never duplicates work. */
export const QUEUES = {
  orders: 'orders',
  waitlist: 'waitlist',
  cancellation: 'cancellation',
  refunds: 'refunds',
  payouts: 'payouts',
  emails: 'emails',
  maintenance: 'maintenance',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const jobIds = {
  orderExpiry: (orderId: string) => `order-expiry_${orderId}`,
  waitlistOffer: (entryId: bigint | number | string) => `waitlist-offer_${entryId}`,
  waitlistNext: (eventId: string) => `waitlist-next_${eventId}`,
  massCancel: (eventId: string) => `cancel_${eventId}`,
  refund: (refundId: string) => `refund_${refundId}`,
  payout: (eventId: string) => `payout_${eventId}`,
  email: (emailId: string) => `email_${emailId}`,
};

export type JobSpec = {
  queue: QueueName;
  name: string;
  data: Record<string, unknown>;
  jobId: string;
  /** absolute time the job should run at; undefined → now */
  runAt?: Date;
};

export type EmitSpec = { room: string; event: string; payload: unknown };

/**
 * Side effects collected inside a DB transaction and dispatched only after commit.
 * If the process dies between commit and dispatch, the DB sweeper re-derives the jobs
 * from Postgres state, so nothing is lost; deterministic job ids prevent duplicates.
 */
export class Effects {
  readonly jobs: JobSpec[] = [];
  readonly emits: EmitSpec[] = [];
  readonly seatChanges: SeatChange[] = [];

  job(spec: JobSpec): this {
    this.jobs.push(spec);
    return this;
  }
  emit(room: string, event: string, payload: unknown): this {
    this.emits.push({ room, event, payload });
    return this;
  }
  seats(change: SeatChange | null): this {
    if (change && change.seats.length > 0) this.seatChanges.push(change);
    return this;
  }
}

export interface EffectSink {
  dispatch(effects: Effects): Promise<void>;
}

/** Retry policy per queue (BullMQ JobsOptions shape). Completed jobs are removed so a deterministic id can be reused. */
export const JOB_DEFAULTS: Record<QueueName, { attempts: number; backoff: { type: 'exponential' | 'fixed'; delay: number }; removeOnComplete: true; removeOnFail: { count: number } }> = {
  orders: { attempts: 10, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  waitlist: { attempts: 10, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  cancellation: { attempts: 1000, backoff: { type: 'fixed', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  refunds: { attempts: 12, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  payouts: { attempts: 10, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  emails: { attempts: 8, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
  maintenance: { attempts: 3, backoff: { type: 'fixed', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 5000 } },
};
