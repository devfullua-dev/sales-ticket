import { randomUUID } from 'node:crypto';
import type { Tx } from './db';
import { Effects, QUEUES, jobIds } from './effects';

export type Actor = { id: string | null; role: 'buyer' | 'organizer' | 'controller' | 'finance' | 'system' };
export const SYSTEM: Actor = { id: null, role: 'system' };

/** Order history: who did what and when (hold, payment, tickets, transfer, refunds, check-ins). */
export async function addHistory(
  tx: Tx,
  orderId: string,
  kind: string,
  actor: Actor,
  data: Record<string, unknown> = {},
  ticketId: bigint | null = null,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO order_history (order_id, ticket_id, kind, actor_id, actor_role, data)
    VALUES (${orderId}::uuid, ${ticketId}, ${kind}, ${actor.id}::uuid, ${actor.role}, ${JSON.stringify(data)}::jsonb)`;
}

export type EmailTemplate =
  | 'tickets'
  | 'ticket_received'
  | 'event_rescheduled'
  | 'event_cancelled'
  | 'refund'
  | 'payment_returned'
  | 'waitlist_offer';

/**
 * Transactional outbox: the e-mail row is committed together with the business change;
 * dedupKey makes the same logical e-mail impossible to create twice.
 */
export async function enqueueEmail(
  tx: Tx,
  effects: Effects,
  input: { dedupKey: string; to: string; subject: string; template: EmailTemplate; payload: Record<string, unknown> },
): Promise<void> {
  const id = randomUUID();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO emails (id, dedup_key, "to", subject, template, payload, message_id)
    VALUES (${id}::uuid, ${input.dedupKey}, ${input.to}, ${input.subject}, ${input.template},
            ${JSON.stringify(input.payload)}::jsonb, ${`<${id}@tickets.local>`})
    ON CONFLICT (dedup_key) DO NOTHING
    RETURNING id`;
  const created = rows[0];
  if (created) {
    effects.job({ queue: QUEUES.emails, name: 'email-send', data: { emailId: created.id }, jobId: jobIds.email(created.id) });
  }
}
