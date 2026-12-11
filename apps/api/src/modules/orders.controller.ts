import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AppError,
  applyPromo,
  holdSeats,
  loadConfig,
  notFound,
  prepareCheckout,
  ProviderError,
  removeSeat,
  type Tx,
  withProviderRetry,
} from '@tickets/core';
import { ApplyPromoInput, CheckoutInput, HoldInput, IdParam, priceOrder } from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { Idempotent } from '../http/idempotency';
import { CheckoutOut, HoldOut, OrderListOut, OrderOut } from '../http/schemas';
import { ApiZodBody, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';
import { ProviderService } from '../infra/effects.service';

const OrderSeatParam = z.object({ id: z.string().uuid(), seatId: z.coerce.number().int().positive() });

type OrderHead = {
  id: string;
  user_id: string;
  event_id: string;
  event_title: string;
  event_starts_at: Date;
  status: z.infer<typeof OrderOut>['status'];
  hold_expires_at: Date;
  subtotal: number;
  discount: number;
  service_fee: number;
  total: number;
  paid_amount: number;
  refunded_amount: number;
  promo_code: string | null;
  promo_kind: 'percent' | 'fixed' | null;
  promo_value: number | null;
  waitlist_entry_id: bigint | null;
  now: Date;
};

const HEAD_SQL = `
  SELECT o.id, o.user_id, o.event_id, e.title AS event_title, e.starts_at AS event_starts_at, o.status::text AS status,
         o.hold_expires_at, o.subtotal, o.discount, o.service_fee, o.total, o.paid_amount, o.refunded_amount,
         p.code AS promo_code, p.kind::text AS promo_kind, p.value AS promo_value, o.waitlist_entry_id, now() AS now
    FROM orders o JOIN events e ON e.id = o.event_id LEFT JOIN promo_codes p ON p.id = o.promo_code_id`;

function headOut(h: OrderHead) {
  return {
    id: h.id,
    eventId: h.event_id,
    eventTitle: h.event_title,
    eventStartsAt: h.event_starts_at.toISOString(),
    status: h.status,
    holdExpiresAt: h.hold_expires_at.toISOString(),
    serverNow: h.now.toISOString(),
    subtotal: h.subtotal,
    discount: h.discount,
    serviceFee: h.service_fee,
    total: h.total,
    paidAmount: h.paid_amount,
    refundedAmount: h.refunded_amount,
    promoCode: h.promo_code,
    isWaitlistOffer: h.waitlist_entry_id !== null,
    payUrl: null as string | null,
  };
}

/** Full order view; buyers see only their own orders (finance may see any). */
export async function loadOrder(tx: Tx, orderId: string, viewer: { id: string; role: string }): Promise<z.infer<typeof OrderOut>> {
  const head = (await tx.$queryRawUnsafe<OrderHead[]>(`${HEAD_SQL} WHERE o.id = $1::uuid`, orderId))[0];
  if (!head) throw notFound('Order');
  if (viewer.role !== 'finance' && head.user_id !== viewer.id) throw notFound('Order');
  const items = await tx.$queryRaw<
    { seat_id: bigint; zone: string; zone_key: string; kind: 'seated' | 'ga'; row: string | null; number: number | null; price: number; discount: number; fee: number }[]
  >`
    SELECT i.event_seat_id AS seat_id, z.name AS zone, s.zone_key, s.kind::text AS kind, s.row_label AS row, s.number,
           i.price, i.discount, i.fee
      FROM order_items i JOIN event_seats s ON s.id = i.event_seat_id
      JOIN event_zones z ON z.event_id = s.event_id AND z.key = s.zone_key
     WHERE i.order_id = ${orderId}::uuid ORDER BY s.zone_key, s.row_label, s.number`;
  const out = headOut(head);
  // while holding, show the price the buyer would pay right now
  if (head.status === 'holding') {
    const t = priceOrder(items.map((i) => i.price), head.promo_kind ? { kind: head.promo_kind, value: head.promo_value ?? 0 } : null);
    out.subtotal = t.subtotal;
    out.discount = t.discount;
    out.serviceFee = t.serviceFee;
    out.total = t.total;
    items.forEach((it, idx) => {
      it.discount = t.lines[idx]!.discount;
      it.fee = t.lines[idx]!.fee;
    });
  }
  const payments = await tx.$queryRaw<{ id: string; status: 'pending' | 'succeeded' | 'failed'; amount: number; created_at: Date; pay_url: string | null }[]>`
    SELECT id, status::text, amount, created_at, pay_url FROM payments WHERE order_id = ${orderId}::uuid ORDER BY created_at`;
  const refunds = await tx.$queryRaw<{ id: string; amount: number; reason: string; status: 'pending' | 'succeeded' | 'failed'; created_at: Date }[]>`
    SELECT id, amount, reason::text, status::text, created_at FROM refunds WHERE order_id = ${orderId}::uuid ORDER BY created_at`;
  const history = await tx.$queryRaw<{ kind: string; actor_role: string; actor_id: string | null; ticket_id: bigint | null; data: Record<string, unknown>; created_at: Date }[]>`
    SELECT kind, actor_role, actor_id, ticket_id, data, created_at FROM order_history WHERE order_id = ${orderId}::uuid ORDER BY id`;
  const pending = payments.filter((p) => p.status === 'pending' && p.pay_url).at(-1);
  return {
    ...out,
    payUrl: head.status === 'awaiting_payment' ? (pending?.pay_url ?? null) : null,
    items: items.map((i) => ({
      seatId: Number(i.seat_id),
      zone: i.zone,
      zoneKey: i.zone_key,
      kind: i.kind,
      row: i.row,
      number: i.number,
      price: i.price,
      discount: i.discount,
      fee: i.fee,
    })),
    payments: payments.map((p) => ({ id: p.id, status: p.status, amount: p.amount, createdAt: p.created_at.toISOString() })),
    refunds: refunds.map((r) => ({ id: r.id, amount: r.amount, reason: r.reason, status: r.status, createdAt: r.created_at.toISOString() })),
    history: history.map((h) => ({
      kind: h.kind,
      actorRole: h.actor_role,
      actorId: viewer.role === 'finance' || h.actor_id === viewer.id ? h.actor_id : null,
      ticketId: h.ticket_id?.toString() ?? null,
      data: h.data,
      createdAt: h.created_at.toISOString(),
    })),
  };
}

@ApiTags('orders')
@ApiErrors()
@Controller()
export class OrdersController {
  constructor(
    private readonly domain: DomainService,
    private readonly provider: ProviderService,
  ) {}

  /** Hold seats (or dance-floor places) for 10 minutes. Adding to an open order keeps its timer. */
  @Roles('buyer')
  @Post('events/:id/holds')
  @Idempotent()
  @ApiZodBody('HoldInput', HoldInput)
  @ApiZodResponse('HoldOut', HoldOut, 201)
  async hold(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(HoldInput)) body: z.infer<typeof HoldInput>,
    @CurrentUser() user: AuthUser,
  ) {
    const r = await this.domain.run((tx, fx) => holdSeats(tx, fx, user.id, id, body, this.domain.durations));
    return { orderId: r.orderId, holdExpiresAt: r.holdExpiresAt.toISOString(), seatIds: r.seatIds, serverNow: r.serverNow.toISOString() };
  }

  @Roles('buyer')
  @Get('events/:id/my-order')
  @ApiZodResponse('OrderOut', OrderOut)
  async current(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    return this.domain.read(async (tx) => {
      const o = (
        await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM orders WHERE user_id = ${user.id}::uuid AND event_id = ${id}::uuid
             AND status IN ('holding', 'awaiting_payment') AND hold_expires_at > now()
           ORDER BY created_at DESC LIMIT 1`
      )[0];
      if (!o) throw notFound('Open order');
      return loadOrder(tx, o.id, user);
    });
  }

  @Roles('buyer')
  @Delete('orders/:id/seats/:seatId')
  @ApiZodResponse('OrderOut', OrderOut)
  async removeSeat(@Param(new ZodPipe(OrderSeatParam)) p: z.infer<typeof OrderSeatParam>, @CurrentUser() user: AuthUser) {
    await this.domain.run((tx, fx) => removeSeat(tx, fx, user.id, p.id, p.seatId));
    return this.domain.read((tx) => loadOrder(tx, p.id, user));
  }

  @Roles('buyer')
  @Post('orders/:id/promo')
  @HttpCode(200)
  @ApiZodBody('ApplyPromoInput', ApplyPromoInput)
  @ApiZodResponse('OrderOut', OrderOut)
  async promo(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(ApplyPromoInput)) body: z.infer<typeof ApplyPromoInput>,
    @CurrentUser() user: AuthUser,
  ) {
    await this.domain.run((tx, fx) => applyPromo(tx, fx, user.id, id, body.code, this.domain.durations));
    return this.domain.read((tx) => loadOrder(tx, id, user));
  }

  /** Freezes the price and opens a payment at the provider. Retries return the same payment. */
  @Roles('buyer')
  @Post('orders/:id/checkout')
  @HttpCode(200)
  @Idempotent()
  @ApiZodBody('CheckoutInput', CheckoutInput)
  @ApiZodResponse('CheckoutOut', CheckoutOut)
  async checkout(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(CheckoutInput)) body: z.infer<typeof CheckoutInput>,
    @CurrentUser() user: AuthUser,
  ) {
    const plan = await this.domain.run((tx) => prepareCheckout(tx, user.id, id));
    if (plan.payUrl && !plan.needsProvider) return { orderId: id, paymentId: plan.paymentId, amount: plan.amount, payUrl: plan.payUrl };
    const cfg = loadConfig();
    try {
      const payment = await withProviderRetry(() =>
        this.provider.get().createPayment(
          {
            merchantRef: plan.paymentId,
            amount: plan.amount,
            returnUrl: `${cfg.PUBLIC_URL}/${body.locale}/orders/${id}`,
            callbackUrl: cfg.PAYSTUB_WEBHOOK_URL,
          },
          plan.paymentId,
        ),
      );
      await this.domain.prisma.$executeRaw`
        UPDATE payments SET provider_payment_id = ${payment.id}, pay_url = ${payment.payUrl}, updated_at = now()
         WHERE id = ${plan.paymentId}::uuid`;
      return { orderId: id, paymentId: plan.paymentId, amount: plan.amount, payUrl: payment.payUrl };
    } catch (err) {
      if (err instanceof ProviderError) {
        throw new AppError('PAYMENT_PROVIDER_ERROR', 503, 'Payment provider is busy, try again in a moment');
      }
      throw err;
    }
  }

  @Roles('buyer')
  @Get('orders')
  @ApiZodResponse('OrderListOut', OrderListOut)
  async mine(@CurrentUser() user: AuthUser) {
    const rows = await this.domain.prisma.$queryRawUnsafe<OrderHead[]>(
      `${HEAD_SQL} WHERE o.user_id = $1::uuid ORDER BY o.created_at DESC LIMIT 100`,
      user.id,
    );
    return { items: rows.map(headOut) };
  }

  @Roles('buyer', 'finance')
  @Get('orders/:id')
  @ApiZodResponse('OrderOut', OrderOut)
  async one(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    return this.domain.read((tx) => loadOrder(tx, id, user));
  }
}

