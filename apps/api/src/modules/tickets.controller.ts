import { Body, Controller, Get, HttpCode, Param, Post, type RawBodyRequest, Req } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  AppError,
  applyWebhook,
  loadConfig,
  notFound,
  qrToken,
  refundTicket,
  transferTicket,
  verifyWebhookSignature,
  type Tx,
  type WebhookPayload,
} from '@tickets/core';
import { quoteRefund, RefundTicketInput, TransferInput } from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Public, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { Idempotent } from '../http/idempotency';
import { RefundOut, TicketListOut, TicketOut, TransferOut } from '../http/schemas';
import { ApiZodBody, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';

const TicketParam = z.object({ id: z.string().regex(/^\d{1,18}$/, 'Ticket id must be numeric') });

type TicketRow = {
  id: bigint;
  order_id: string;
  event_id: string;
  title: string;
  event_status: string;
  starts_at: Date;
  rescheduled_at: Date | null;
  venue_name: string;
  city: string;
  zone: string;
  kind: 'seated' | 'ga';
  row: string | null;
  number: number | null;
  status: z.infer<typeof TicketOut>['status'];
  nonce: string;
  paid_price: number;
  fee: number;
  checked_in_at: Date | null;
  buyer_id: string;
  now: Date;
};

async function loadTickets(tx: Tx, ownerId: string, ticketId?: bigint): Promise<z.infer<typeof TicketOut>[]> {
  const d = loadConfig().durations;
  const rows = await tx.$queryRawUnsafe<TicketRow[]>(
    `SELECT t.id, t.order_id, t.event_id, e.title, e.status::text AS event_status, e.starts_at, e.rescheduled_at,
            v.name AS venue_name, e.city, z.name AS zone, s.kind::text AS kind, s.row_label AS row, s.number,
            t.status::text AS status, t.nonce, t.paid_price, t.fee, t.checked_in_at, o.user_id AS buyer_id, now() AS now
       FROM tickets t
       JOIN events e ON e.id = t.event_id JOIN venues v ON v.id = e.venue_id
       JOIN event_seats s ON s.id = t.event_seat_id
       JOIN event_zones z ON z.event_id = s.event_id AND z.key = s.zone_key
       JOIN orders o ON o.id = t.order_id
      WHERE t.owner_id = $1::uuid ${ticketId !== undefined ? 'AND t.id = $2' : ''}
      ORDER BY e.starts_at DESC, t.id LIMIT 300`,
    ...(ticketId !== undefined ? [ownerId, ticketId] : [ownerId]),
  );
  const secret = loadConfig().QR_SECRET;
  return rows.map((t) => {
    const valid = t.status === 'valid';
    const own = t.buyer_id === ownerId;
    const quote = quoteRefund({
      paidPrice: t.paid_price,
      fee: t.fee,
      eventStatus: t.event_status as never,
      eventStartsAt: t.starts_at,
      rescheduledAt: t.rescheduled_at,
      now: t.now,
      daySeconds: d.daySeconds,
    });
    const refundable = valid && own && !t.checked_in_at && quote.allowed;
    return {
      id: t.id.toString(),
      orderId: t.order_id,
      eventId: t.event_id,
      eventTitle: t.title,
      eventStatus: t.event_status as never,
      startsAt: t.starts_at.toISOString(),
      venueName: t.venue_name,
      city: t.city,
      seat: { zone: t.zone, kind: t.kind, row: t.row, number: t.number },
      status: t.status,
      qr: valid ? qrToken(secret, t.id, t.nonce, t.event_id) : null,
      paidPrice: t.paid_price,
      fee: t.fee,
      checkedInAt: t.checked_in_at?.toISOString() ?? null,
      ownPurchase: own,
      refund: {
        allowed: refundable,
        amount: refundable && quote.allowed ? quote.amount : 0,
        policy: quote.allowed ? quote.policy : null,
        reason: !valid ? 'TICKET_NOT_VALID' : !own ? 'RECEIVED_TICKET' : quote.allowed ? null : quote.reason,
      },
      transferAllowed:
        valid &&
        !t.checked_in_at &&
        ['on_sale', 'sold_out', 'rescheduled'].includes(t.event_status) &&
        t.starts_at.getTime() - t.now.getTime() >= d.transferCutoffSeconds * 1000,
    };
  });
}

@ApiTags('tickets')
@ApiErrors()
@Controller()
export class TicketsController {
  constructor(private readonly domain: DomainService) {}

  @Roles('buyer')
  @Get('tickets')
  @ApiZodResponse('TicketListOut', TicketListOut)
  async list(@CurrentUser() user: AuthUser) {
    return { items: await this.domain.read((tx) => loadTickets(tx, user.id)) };
  }

  @Roles('buyer')
  @Get('tickets/:id')
  @ApiZodResponse('TicketOut', TicketOut)
  async one(@Param(new ZodPipe(TicketParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    const t = (await this.domain.read((tx) => loadTickets(tx, user.id, BigInt(id))))[0];
    if (!t) throw notFound('Ticket');
    return t;
  }

  @Roles('buyer')
  @Post('tickets/:id/refund')
  @HttpCode(200)
  @Idempotent()
  @ApiZodBody('RefundTicketInput', RefundTicketInput)
  @ApiZodResponse('RefundOut', RefundOut)
  async refund(
    @Param(new ZodPipe(TicketParam)) { id }: { id: string },
    @Body(new ZodPipe(RefundTicketInput)) _body: z.infer<typeof RefundTicketInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.domain.run((tx, fx) => refundTicket(tx, fx, user.id, BigInt(id), this.domain.durations));
  }

  @Roles('buyer')
  @Post('tickets/:id/transfer')
  @HttpCode(200)
  @Idempotent()
  @ApiZodBody('TransferInput', TransferInput)
  @ApiZodResponse('TransferOut', TransferOut)
  async transfer(
    @Param(new ZodPipe(TicketParam)) { id }: { id: string },
    @Body(new ZodPipe(TransferInput)) body: z.infer<typeof TransferInput>,
    @CurrentUser() user: AuthUser,
  ) {
    const r = await this.domain.run((tx, fx) => transferTicket(tx, fx, user.id, BigInt(id), body.email, this.domain.durations));
    return { newTicketId: r.newTicketId.toString() };
  }

  /** Provider webhook: HMAC over the raw body; bad signature → 401, nothing processed. */
  @Public()
  @Post('payments/webhook')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  async webhook(@Req() req: RawBodyRequest<Request>) {
    const raw = req.rawBody?.toString('utf8') ?? '';
    if (!verifyWebhookSignature(loadConfig().PAYSTUB_WEBHOOK_SECRET, req.header('x-paystub-signature'), raw)) {
      throw new AppError('WEBHOOK_SIGNATURE_INVALID', 401, 'Invalid webhook signature');
    }
    const payload = JSON.parse(raw) as WebhookPayload;
    if (!payload?.id || !payload.type || !payload.data?.merchantRef) {
      throw new AppError('VALIDATION_ERROR', 400, 'Malformed webhook');
    }
    const result = await applyWebhook(this.domain.prisma, this.domain.effects, payload, this.domain.durations);
    return { ok: true, result };
  }
}
