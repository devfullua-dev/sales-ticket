import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AppError,
  cancelEvent,
  cancellationProgress,
  createEvent,
  createPromo,
  createVenue,
  forbidden,
  notFound,
  ownEvent,
  publishEvent,
  rescheduleEvent,
  setSeatPrices,
  setSeatsBlocked,
} from '@tickets/core';
import {
  CreateEventInput,
  CreatePromoInput,
  IdParam,
  PageQuery,
  RescheduleInput,
  SetSeatBlockedInput,
  SetSeatPriceInput,
  VenueLayoutInput,
} from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import {
  CancellationOut,
  CountOut,
  EventStatsOut,
  IdOut,
  OrganizerEventListOut,
  PayoutListOut,
  PromoListOut,
  PromoOut,
  VenueListOut,
  VenueOut,
} from '../http/schemas';
import { ApiZodBody, ApiZodQuery, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';
import { summary } from './events.controller';

const AddControllerInput = z.object({ email: z.string().trim().toLowerCase().email() });

/** Organizer area: every endpoint is scoped to the caller's own venues and events. */
@ApiTags('organizer')
@ApiErrors()
@Roles('organizer')
@Controller('organizer')
export class OrganizerController {
  constructor(private readonly domain: DomainService) {}

  @Post('venues')
  @ApiZodBody('VenueLayoutInput', VenueLayoutInput)
  @ApiZodResponse('IdOut', IdOut, 201)
  async createVenue(@Body(new ZodPipe(VenueLayoutInput)) body: z.infer<typeof VenueLayoutInput>, @CurrentUser() user: AuthUser) {
    return { id: await this.domain.run((tx) => createVenue(tx, user.id, body)) };
  }

  @Get('venues')
  @ApiZodResponse('VenueListOut', VenueListOut)
  async venues(@CurrentUser() user: AuthUser) {
    const rows = await this.domain.prisma.venue.findMany({ where: { organizerId: user.id }, orderBy: { name: 'asc' } });
    return { items: rows.map((v) => ({ id: v.id, name: v.name, city: v.city, capacity: v.capacity, width: v.width, height: v.height })) };
  }

  @Get('venues/:id')
  @ApiZodResponse('VenueOut', VenueOut)
  async venue(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    const v = await this.domain.prisma.venue.findUnique({ where: { id } });
    if (!v) throw notFound('Venue');
    if (v.organizerId !== user.id) throw forbidden();
    return { id: v.id, name: v.name, city: v.city, capacity: v.capacity, width: v.width, height: v.height, layout: v.layout as Record<string, unknown> };
  }

  @Post('events')
  @ApiZodBody('CreateEventInput', CreateEventInput)
  @ApiZodResponse('IdOut', IdOut, 201)
  async createEvent(@Body(new ZodPipe(CreateEventInput)) body: z.infer<typeof CreateEventInput>, @CurrentUser() user: AuthUser) {
    return { id: await this.domain.run((tx) => createEvent(tx, user.id, body)) };
  }

  @Get('events')
  @ApiZodQuery(PageQuery)
  @ApiZodResponse('OrganizerEventListOut', OrganizerEventListOut)
  async events(@Query(new ZodPipe(PageQuery)) q: z.infer<typeof PageQuery>, @CurrentUser() user: AuthUser) {
    const rows = await this.domain.prisma.$queryRaw<
      (Parameters<typeof summary>[0] & { capacity: number; sold_count: number; total: bigint })[]
    >`
      SELECT e.id, e.title, e.city, e.category, e.starts_at, e.sales_start_at, e.status::text, e.min_price, e.max_price,
             v.name AS venue_name, true AS has_seats, e.capacity, e.sold_count, count(*) OVER () AS total
        FROM events e JOIN venues v ON v.id = e.venue_id
       WHERE e.organizer_id = ${user.id}::uuid
       ORDER BY e.starts_at DESC LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
    return {
      items: rows.map((r) => ({ ...summary(r), capacity: r.capacity, soldCount: r.sold_count })),
      total: Number(rows[0]?.total ?? 0),
    };
  }

  @Post('events/:id/publish')
  @HttpCode(200)
  @ApiZodResponse('IdOut', IdOut)
  async publish(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    await this.domain.run((tx) => publishEvent(tx, user.id, id));
    return { id };
  }

  @Put('events/:id/seat-prices')
  @ApiZodBody('SetSeatPriceInput', SetSeatPriceInput)
  @ApiZodResponse('CountOut', CountOut)
  async prices(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(SetSeatPriceInput)) body: z.infer<typeof SetSeatPriceInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return { updated: await this.domain.run((tx, fx) => setSeatPrices(tx, fx, user.id, id, body.seatIds, body.price)) };
  }

  @Put('events/:id/blocked-seats')
  @ApiZodBody('SetSeatBlockedInput', SetSeatBlockedInput)
  @ApiZodResponse('CountOut', CountOut)
  async block(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(SetSeatBlockedInput)) body: z.infer<typeof SetSeatBlockedInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return { updated: await this.domain.run((tx, fx) => setSeatsBlocked(tx, fx, user.id, id, body.seatIds, body.blocked)) };
  }

  @Post('events/:id/promo-codes')
  @ApiZodBody('CreatePromoInput', CreatePromoInput)
  @ApiZodResponse('IdOut', IdOut, 201)
  async promo(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(CreatePromoInput)) body: z.infer<typeof CreatePromoInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return { id: await this.domain.run((tx) => createPromo(tx, user.id, id, body)) };
  }

  @Get('events/:id/promo-codes')
  @ApiZodResponse('PromoListOut', PromoListOut)
  async promos(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    return this.domain.read(async (tx) => {
      await ownEvent(tx, user.id, id);
      const rows = await tx.$queryRaw<z.infer<typeof PromoOut>[]>`
        SELECT id, code, kind::text AS kind, value, max_uses AS "maxUses", used_count AS "usedCount"
          FROM promo_codes WHERE event_id = ${id}::uuid ORDER BY created_at`;
      return { items: rows };
    });
  }

  @Post('events/:id/reschedule')
  @HttpCode(200)
  @ApiZodBody('RescheduleInput', RescheduleInput)
  @ApiZodResponse('IdOut', IdOut)
  async reschedule(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(RescheduleInput)) body: z.infer<typeof RescheduleInput>,
    @CurrentUser() user: AuthUser,
  ) {
    await this.domain.run((tx, fx) => rescheduleEvent(tx, fx, user.id, id, body.startsAt));
    return { id };
  }

  /** Cancel: sales/transfers stop at once, refunds run in the background. Repeating it is safe. */
  @Post('events/:id/cancel')
  @HttpCode(200)
  @ApiZodResponse('CancellationOut', CancellationOut)
  async cancel(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    await this.domain.run((tx, fx) => cancelEvent(tx, fx, user.id, id));
    return this.cancellation({ id }, user);
  }

  @Get('events/:id/cancellation')
  @ApiZodResponse('CancellationOut', CancellationOut)
  async cancellation(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    await this.domain.read((tx) => ownEvent(tx, user.id, id));
    const p = await cancellationProgress(this.domain.prisma, id);
    if (!p) throw notFound('Cancellation');
    return p;
  }

  @Post('events/:id/controllers')
  @HttpCode(200)
  @ApiZodBody('AddControllerInput', AddControllerInput)
  @ApiZodResponse('IdOut', IdOut)
  async addController(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(AddControllerInput)) body: z.infer<typeof AddControllerInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.domain.run(async (tx) => {
      await ownEvent(tx, user.id, id);
      const c = (await tx.$queryRaw<{ id: string; role: string }[]>`SELECT id, role::text FROM users WHERE email = ${body.email}`)[0];
      if (!c || c.role !== 'controller') throw new AppError('NOT_FOUND', 404, 'No controller account with this e-mail');
      await tx.$executeRaw`INSERT INTO event_controllers (event_id, user_id) VALUES (${id}::uuid, ${c.id}::uuid) ON CONFLICT DO NOTHING`;
      return { id: c.id };
    });
  }

  /** Sales by hour and zone, fill rate and the queue → payment funnel. No buyer personal data. */
  @Get('events/:id/stats')
  @ApiZodResponse('EventStatsOut', EventStatsOut)
  async stats(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    const started = performance.now();
    return this.domain.read(async (tx) => {
      await ownEvent(tx, user.id, id);
      const byHour = await tx.$queryRaw<{ hour: Date; tickets: bigint; revenue: bigint }[]>`
        SELECT date_trunc('hour', o.paid_at) AS hour, count(i.id) AS tickets, sum(i.price - i.discount) AS revenue
          FROM orders o JOIN order_items i ON i.order_id = o.id
         WHERE o.event_id = ${id}::uuid AND o.paid_at IS NOT NULL
         GROUP BY 1 ORDER BY 1`;
      const byZone = await tx.$queryRaw<{ zone_key: string; name: string; capacity: number; sold: bigint; revenue: bigint | null }[]>`
        SELECT z.key AS zone_key, z.name, z.capacity,
               count(t.id) AS sold, sum(t.paid_price) AS revenue
          FROM event_zones z
          LEFT JOIN event_seats s ON s.event_id = z.event_id AND s.zone_key = z.key
          LEFT JOIN tickets t ON t.event_seat_id = s.id AND t.status = 'valid'
         WHERE z.event_id = ${id}::uuid GROUP BY z.key, z.name, z.capacity ORDER BY z.key`;
      const fill = (
        await tx.$queryRaw<{ capacity: bigint; sold: bigint; held: bigint; blocked: bigint }[]>`
          SELECT count(*) AS capacity,
                 count(*) FILTER (WHERE state = 'sold') AS sold,
                 count(*) FILTER (WHERE state = 'free' AND hold_order_id IS NOT NULL AND hold_expires_at > now()) AS held,
                 count(*) FILTER (WHERE state = 'blocked') AS blocked
            FROM event_seats WHERE event_id = ${id}::uuid`
      )[0]!;
      const queue = (
        await tx.$queryRaw<{ joined: bigint; admitted: bigint; paid: bigint }[]>`
          SELECT count(*) AS joined, count(*) FILTER (WHERE admitted_at IS NOT NULL) AS admitted,
                 count(*) FILTER (WHERE reached_payment) AS paid
            FROM queue_entries WHERE event_id = ${id}::uuid`
      )[0]!;
      const capacity = Number(fill.capacity);
      const sold = Number(fill.sold);
      return {
        byHour: byHour.map((h) => ({ hour: h.hour.toISOString(), tickets: Number(h.tickets), revenue: Number(h.revenue) })),
        byZone: byZone.map((z) => ({ zoneKey: z.zone_key, name: z.name, capacity: z.capacity, sold: Number(z.sold), revenue: Number(z.revenue ?? 0) })),
        fill: {
          capacity,
          sold,
          held: Number(fill.held),
          blocked: Number(fill.blocked),
          percent: capacity ? Math.round((sold / capacity) * 1000) / 10 : 0,
        },
        queue: { joined: Number(queue.joined), admitted: Number(queue.admitted), reachedPayment: Number(queue.paid) },
        tookMs: Math.round(performance.now() - started),
      };
    });
  }

  @Get('payouts')
  @ApiZodResponse('PayoutListOut', PayoutListOut)
  async payouts(@CurrentUser() user: AuthUser) {
    const rows = await this.domain.prisma.$queryRaw<
      { event_id: string; title: string; sales: number; refunds: number; commission: number; amount: number; created_at: Date }[]
    >`
      SELECT p.event_id, e.title, p.sales, p.refunds, p.commission, p.amount, p.created_at
        FROM payouts p JOIN events e ON e.id = p.event_id WHERE p.organizer_id = ${user.id}::uuid
       ORDER BY p.created_at DESC LIMIT 200`;
    return {
      items: rows.map((r) => ({
        eventId: r.event_id,
        eventTitle: r.title,
        sales: r.sales,
        refunds: r.refunds,
        commission: r.commission,
        amount: r.amount,
        createdAt: r.created_at.toISOString(),
      })),
    };
  }
}
