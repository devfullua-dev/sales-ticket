import type { PrismaClient } from '@prisma/client';
import { rooms, WS, type CancelProgress } from '@tickets/shared';
import { withTx } from './db';
import { Effects, type EffectSink } from './effects';
import { refundOrderForCancellation } from './refunds';

/**
 * Mass cancellation worker loop. All progress lives in Postgres (refund rows, unique per order and
 * reason), so the loop can be killed at any point and resumed by any worker copy: it simply picks
 * up orders that still have no cancellation refund. Each order is its own short transaction.
 */
export async function runMassCancellation(
  db: PrismaClient,
  sink: EffectSink,
  eventId: string,
  opts: { batchSize?: number; onProgress?: (p: CancelProgress) => Promise<void> | void; shouldStop?: () => boolean } = {},
): Promise<CancelProgress> {
  const batchSize = opts.batchSize ?? 200;
  for (;;) {
    if (opts.shouldStop?.()) break;
    const batch = await db.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM orders o
       WHERE o.event_id = ${eventId}::uuid AND o.status IN ('paid', 'partially_refunded') AND o.refunded_amount < o.paid_amount
         AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.reason = 'event_cancelled')
         AND EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.status = 'valid')
       ORDER BY o.id LIMIT ${batchSize}`;
    if (batch.length === 0) break;
    for (const { id } of batch) {
      const effects = new Effects();
      await withTx(db, (tx) => refundOrderForCancellation(tx, effects, id));
      await sink.dispatch(effects);
    }
    await db.$executeRaw`UPDATE cancellations SET heartbeat_at = now() WHERE event_id = ${eventId}::uuid`;
    const progress = await cancellationProgress(db, eventId);
    if (progress) {
      const fx = new Effects().emit(rooms.eventAdmin(eventId), WS.cancelProgress, progress);
      await sink.dispatch(fx);
      await opts.onProgress?.(progress);
    }
  }
  return (await cancellationProgress(db, eventId)) ?? { eventId, total: 0, refunded: 0, status: 'completed' };
}

export async function cancellationProgress(db: PrismaClient, eventId: string): Promise<CancelProgress | null> {
  const c = (
    await db.$queryRaw<{ total_orders: number; refunded_count: number; status: 'running' | 'completed' }[]>`
      SELECT total_orders, refunded_count, status::text AS status FROM cancellations WHERE event_id = ${eventId}::uuid`
  )[0];
  if (!c) return null;
  return { eventId, total: c.total_orders, refunded: c.refunded_count, status: c.status };
}
