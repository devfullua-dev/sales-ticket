import nodemailer, { type Transporter } from 'nodemailer';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { type AppConfig, PrismaClient, qrToken } from '@tickets/core';
import { formatMoney } from '@tickets/shared';

type EmailRow = {
  id: string;
  to: string;
  subject: string;
  template: string;
  payload: Record<string, unknown>;
  message_id: string;
  stale: boolean;
};

type TicketForPdf = {
  id: bigint;
  nonce: string;
  event_id: string;
  title: string;
  starts_at: Date;
  venue: string;
  city: string;
  zone: string;
  row: string | null;
  number: number | null;
  kind: string;
  paid_price: number;
};

async function ticketsPdf(tickets: TicketForPdf[], secret: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A5', margin: 36 });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  for (const [i, t] of tickets.entries()) {
    if (i > 0) doc.addPage();
    const token = qrToken(secret, t.id, t.nonce, t.event_id);
    const png = await QRCode.toBuffer(token, { errorCorrectionLevel: 'M', width: 260, margin: 1 });
    doc.fontSize(18).text(t.title, { align: 'center' });
    doc.moveDown(0.3).fontSize(11).text(`${t.venue}, ${t.city}`, { align: 'center' });
    doc.text(t.starts_at.toISOString().replace('T', ' ').slice(0, 16) + ' UTC', { align: 'center' });
    doc.moveDown(0.5);
    const place = t.kind === 'ga' ? `${t.zone} (dance floor)` : `${t.zone} · row ${t.row} · seat ${t.number}`;
    doc.fontSize(13).text(place, { align: 'center' });
    doc.image(png, (doc.page.width - 200) / 2, doc.y + 10, { width: 200 });
    doc.y += 220;
    doc.fontSize(9).text(token, { align: 'center' });
    doc.text(`Ticket #${t.id} · ${formatMoney(t.paid_price, 'en')}`, { align: 'center' });
  }
  doc.end();
  return done;
}

const TEXTS: Record<string, (p: Record<string, unknown>) => string> = {
  tickets: () => 'Дякуємо за покупку! Квитки з QR-кодами — у вкладенні (PDF) та в особистому кабінеті.\nThank you! Your tickets are attached.',
  ticket_received: () => 'Вам передали квиток. Він у вкладенні та в особистому кабінеті.\nA ticket was transferred to you.',
  event_rescheduled: (p) => `Подію перенесено на ${String(p.startsAt)}. Протягом 14 днів можна повернути повну вартість квитка.\nThe event was rescheduled.`,
  event_cancelled: () => 'Подію скасовано. Гроші, включно із сервісним збором, повернуться автоматично.\nThe event was cancelled; you will be refunded in full.',
  refund: (p) => `Оформлено повернення ${formatMoney(Number(p.amount), 'uk')}.\nRefund of ${formatMoney(Number(p.amount), 'en')} is on its way.`,
  payment_returned: (p) =>
    `Оплата надійшла після закінчення утримання, і місця вже зайняті. Повертаємо ${formatMoney(Number(p.amount), 'uk')} повністю.\nYour payment arrived too late; it is refunded in full.`,
  waitlist_offer: (p) => `Для вас звільнилось місце! Пропозиція діє до ${String(p.expiresAt)}.\nA seat is available for you for 30 minutes.`,
};

/**
 * E-mail delivery from the outbox. A row is claimed (pending → sending) before sending and marked
 * sent after; if a worker dies in between, the stale "sending" row is first checked against the mail
 * server by its Message-ID, so a retry never delivers the same e-mail twice.
 */
export class Mailer {
  private transport: Transporter;

  constructor(
    private readonly db: PrismaClient,
    private readonly cfg: AppConfig,
  ) {
    this.transport = nodemailer.createTransport({ host: cfg.SMTP_HOST, port: cfg.SMTP_PORT, secure: false, ignoreTLS: true });
  }

  private async alreadyDelivered(messageId: string): Promise<boolean> {
    if (!this.cfg.MAILPIT_API_URL) return false;
    try {
      const q = encodeURIComponent(`message-id:"${messageId.replace(/[<>]/g, '')}"`);
      const res = await fetch(`${this.cfg.MAILPIT_API_URL}/api/v1/search?query=${q}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return false;
      const body = (await res.json()) as { messages_count?: number; total?: number };
      return (body.messages_count ?? body.total ?? 0) > 0;
    } catch {
      return false;
    }
  }

  async send(emailId: string): Promise<'sent' | 'noop' | 'already'> {
    const claimed = (
      await this.db.$queryRaw<EmailRow[]>`
        UPDATE emails SET status = 'sending', locked_at = now(), attempts = attempts + 1
         WHERE id = ${emailId}::uuid
           AND (status = 'pending' OR (status = 'sending' AND locked_at < now() - interval '60 seconds'))
         RETURNING id, "to", subject, template, payload, message_id,
                   (attempts > 1) AS stale`
    )[0];
    if (!claimed) return 'noop';
    if (claimed.stale && (await this.alreadyDelivered(claimed.message_id))) {
      await this.db.$executeRaw`UPDATE emails SET status = 'sent', sent_at = now() WHERE id = ${emailId}::uuid`;
      return 'already';
    }
    try {
      const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
      const p = claimed.payload;
      if (claimed.template === 'tickets' || claimed.template === 'ticket_received') {
        const tickets = await this.db.$queryRaw<TicketForPdf[]>`
          SELECT t.id, t.nonce, t.event_id, e.title, e.starts_at, v.name AS venue, e.city, z.name AS zone,
                 s.row_label AS row, s.number, s.kind::text AS kind, t.paid_price
            FROM tickets t JOIN events e ON e.id = t.event_id JOIN venues v ON v.id = e.venue_id
            JOIN event_seats s ON s.id = t.event_seat_id JOIN event_zones z ON z.event_id = s.event_id AND z.key = s.zone_key
           WHERE t.status = 'valid' AND (t.order_id::text = ${String(p.orderId ?? '')} OR t.id::text = ${String(p.ticketId ?? '')})
           ORDER BY t.id`;
        if (tickets.length > 0) {
          attachments.push({ filename: 'tickets.pdf', content: await ticketsPdf(tickets, this.cfg.QR_SECRET), contentType: 'application/pdf' });
        }
      }
      await this.transport.sendMail({
        from: this.cfg.MAIL_FROM,
        to: claimed.to,
        subject: claimed.subject,
        text: (TEXTS[claimed.template] ?? (() => claimed.subject))(p),
        messageId: claimed.message_id,
        attachments,
      });
      await this.db.$executeRaw`UPDATE emails SET status = 'sent', sent_at = now(), last_error = NULL WHERE id = ${emailId}::uuid`;
      return 'sent';
    } catch (err) {
      await this.db.$executeRaw`
        UPDATE emails SET status = 'pending', last_error = ${(err as Error).message.slice(0, 500)} WHERE id = ${emailId}::uuid`;
      throw err;
    }
  }

  async markFailed(emailId: string, error: string): Promise<void> {
    await this.db.$executeRaw`UPDATE emails SET status = 'failed', last_error = ${error.slice(0, 500)} WHERE id = ${emailId}::uuid AND status <> 'sent'`;
  }
}
