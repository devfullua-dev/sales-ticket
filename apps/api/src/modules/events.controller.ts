import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  admitTick,
  joinQueue,
  joinWaitlist,
  leaveWaitlist,
  notFound,
  notifyQueueUsers,
  Prisma,
  queueView,
  waitlistPosition,
} from '@tickets/core';
import { EventSearchQuery, IdParam } from '@tickets/shared';
import { CurrentUser, MaybeUser, OptionalAuth, Public, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { EventDetailsOut, EventSearchOut, QueueOut, SeatMapOut, ServerTimeOut, WaitlistOut } from '../http/schemas';
import { ApiZodQuery, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';

const SORTS: Record<string, Prisma.Sql> = {
  date_asc: Prisma.sql`e.starts_at ASC, e.id`,
  date_desc: Prisma.sql`e.starts_at DESC, e.id`,
  price_asc: Prisma.sql`e.min_price ASC, e.starts_at, e.id`,
  price_desc: Prisma.sql`e.max_price DESC, e.starts_at, e.id`,
  popular: Prisma.sql`e.sold_count DESC, e.starts_at, e.id`,
};

const FREE_SEAT = Prisma.sql`EXISTS (SELECT 1 FROM event_seats s WHERE s.event_id = e.id AND s.state = 'free'
  AND NOT s.reserved_for_waitlist AND (s.hold_order_id IS NULL OR s.hold_expires_at <= now()))`;

type SummaryRow = {
  id: string;
  title: string;
  city: string;
  category: string;
  starts_at: Date;
  sales_start_at: Date;
  status: string;
  min_price: number;
  max_price: number;
  venue_name: string;
  has_seats: boolean;
};

export function summary(r: SummaryRow) {
  return {
    id: r.id,
    title: r.title,
    city: r.city,
    category: r.category as never,
    startsAt: r.starts_at.toISOString(),
    salesStartAt: r.sales_start_at.toISOString(),
    status: r.status as never,
    minPrice: r.min_price,
    maxPrice: r.max_price,
    venueName: r.venue_name,
    hasSeats: r.has_seats,
  };
}

const STATUS_CODE: Record<string, number> = { free: 0, held: 1, sold: 2, unavailable: 3 };

@ApiTags('events')
@ApiErrors()
@Controller()
export class EventsController {
  constructor(private readonly domain: DomainService) {}

  @Public()
  @Get('time')
  @ApiZodResponse('ServerTimeOut', ServerTimeOut)
  async time() {
    const rows = await this.domain.prisma.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    return { serverNow: rows[0]!.now.toISOString() };
  }

  @Public()
  @Get('events')
  @ApiZodQuery(EventSearchQuery)
  @ApiZodResponse('EventSearchOut', EventSearchOut)
  async search(@Query(new ZodPipe(EventSearchQuery)) q: EventSearchQuery) {
    const started = performance.now();
    const where: Prisma.Sql[] = [Prisma.sql`e.status IN ('on_sale', 'sold_out', 'rescheduled') AND e.starts_at > now()`];
    if (q.q) where.push(Prisma.sql`(lower(e.title) LIKE ${`%${q.q.toLowerCase()}%`} OR lower(v.name) LIKE ${`%${q.q.toLowerCase()}%`})`);
    if (q.city) where.push(Prisma.sql`lower(e.city) = ${q.city.toLowerCase()}`);
    if (q.category) where.push(Prisma.sql`e.category = ${q.category}`);
    if (q.dateFrom) where.push(Prisma.sql`e.starts_at >= ${q.dateFrom}`);
    if (q.dateTo) where.push(Prisma.sql`e.starts_at <= ${q.dateTo}`);
    if (q.priceMin !== undefined) where.push(Prisma.sql`e.max_price >= ${q.priceMin}`);
    if (q.priceMax !== undefined) where.push(Prisma.sql`e.min_price <= ${q.priceMax}`);
    if (q.available) where.push(FREE_SEAT);
    const offset = (q.page - 1) * q.pageSize;
    const rows = await this.domain.prisma.$queryRaw<(SummaryRow & { total: bigint })[]>`
      SELECT e.id, e.title, e.city, e.category, e.starts_at, e.sales_start_at, e.status::text, e.min_price, e.max_price,
             v.name AS venue_name, ${FREE_SEAT} AS has_seats, count(*) OVER () AS total
        FROM events e JOIN venues v ON v.id = e.venue_id
       WHERE ${Prisma.join(where, ' AND ')}
       ORDER BY ${SORTS[q.sort]!}
       LIMIT ${q.pageSize} OFFSET ${offset}`;
    let total = Number(rows[0]?.total ?? 0);
    if (rows.length === 0 && offset > 0) {
      const c = await this.domain.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM events e JOIN venues v ON v.id = e.venue_id WHERE ${Prisma.join(where, ' AND ')}`;
      total = Number(c[0]?.n ?? 0);
    }
    return { items: rows.map(summary), total, page: q.page, pageSize: q.pageSize, tookMs: Math.round(performance.now() - started) };
  }

  @OptionalAuth()
  @Get('events/:id')
  @ApiZodResponse('EventDetailsOut', EventDetailsOut)
  async details(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @MaybeUser() user: AuthUser | null) {
    const viewer = user?.id ?? '00000000-0000-0000-0000-000000000000';
    const db = this.domain.prisma;
    const rows = await db.$queryRaw<
      (SummaryRow & {
        description: string;
        per_user_limit: number;
        organizer_id: string;
        venue_id: string;
        width: number;
        height: number;
        queue_engaged: boolean;
        queue_threshold: number;
        queue_capacity: number;
        rescheduled_at: Date | null;
        now: Date;
      })[]
    >`
      SELECT e.id, e.title, e.city, e.category, e.starts_at, e.sales_start_at, e.status::text, e.min_price, e.max_price,
             v.name AS venue_name, ${FREE_SEAT} AS has_seats, e.description, e.per_user_limit, e.organizer_id, v.id AS venue_id,
             v.width, v.height, e.queue_engaged, e.queue_threshold, e.queue_capacity, e.rescheduled_at, now() AS now
        FROM events e JOIN venues v ON v.id = e.venue_id
       WHERE e.id = ${id}::uuid AND (e.status <> 'draft' OR e.organizer_id = ${viewer}::uuid)`;
    const r = rows[0];
    if (!r) throw notFound('Event');
    const zones = await db.$queryRaw<{ key: string; name: string; kind: 'seated' | 'ga'; color: string; price: number; capacity: number; rect: unknown }[]>`
      SELECT key, name, kind::text, color, price, capacity, rect FROM event_zones WHERE event_id = ${id}::uuid ORDER BY key`;
    return {
      ...summary(r),
      description: r.description,
      perUserLimit: r.per_user_limit,
      organizerId: r.organizer_id,
      venue: { id: r.venue_id, name: r.venue_name, width: r.width, height: r.height },
      zones: zones.map((z) => ({ ...z, rect: (z.rect as never) ?? null })),
      queue: { engaged: r.queue_engaged, threshold: r.queue_threshold, capacity: r.queue_capacity },
      rescheduledAt: r.rescheduled_at?.toISOString() ?? null,
      serverNow: r.now.toISOString(),
    };
  }

  /** Full seat map with live statuses (held seats whose time passed already show as free). */
  @OptionalAuth()
  @Get('events/:id/seats')
  @ApiZodResponse('SeatMapOut', SeatMapOut)
  async seats(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @MaybeUser() user: AuthUser | null) {
    const viewer = user?.id ?? '00000000-0000-0000-0000-000000000000';
    const started = performance.now();
    return this.domain.read(async (tx) => {
      const ev = (
        await tx.$queryRaw<{ width: number; height: number; status: string; seq: bigint | null; now: Date }[]>`
          SELECT v.width, v.height, e.status::text,
                 (SELECT max(seq) FROM seat_changes c WHERE c.event_id = e.id) AS seq, now() AS now
            FROM events e JOIN venues v ON v.id = e.venue_id
           WHERE e.id = ${id}::uuid AND (e.status <> 'draft' OR e.organizer_id = ${viewer}::uuid)`
      )[0];
      if (!ev) throw notFound('Event');
      const zones = await tx.$queryRaw<{ key: string; name: string; kind: 'seated' | 'ga'; color: string; price: number; capacity: number; rect: unknown }[]>`
        SELECT key, name, kind::text, color, price, capacity, rect FROM event_zones WHERE event_id = ${id}::uuid ORDER BY key`;
      const closed = !['on_sale', 'sold_out', 'rescheduled', 'draft'].includes(ev.status);
      const rows = await tx.$queryRaw<
        { id: bigint; zone_key: string; kind: string; row_label: string | null; number: number | null; x: number | null; y: number | null; price: number; st: string; hold_ms: number | null }[]
      >`
        SELECT s.id, s.zone_key, s.kind::text, s.row_label, s.number, s.x, s.y, s.price,
               CASE WHEN s.state = 'blocked' THEN 'unavailable' WHEN s.state = 'sold' THEN 'sold'
                    WHEN s.hold_order_id IS NOT NULL AND s.hold_expires_at > now() THEN 'held'
                    WHEN s.reserved_for_waitlist THEN 'held' ELSE 'free' END AS st,
               CASE WHEN s.hold_order_id IS NOT NULL AND s.hold_expires_at > now()
                    THEN (extract(epoch FROM s.hold_expires_at) * 1000)::bigint END::float8 AS hold_ms
          FROM event_seats s WHERE s.event_id = ${id}::uuid ORDER BY s.id`;
      const zoneIndex = new Map(zones.map((z, i) => [z.key, i]));
      const seats = { ids: [] as number[], x: [] as number[], y: [] as number[], zone: [] as number[], row: [] as string[], num: [] as number[], price: [] as number[], status: [] as number[], holdUntil: [] as (number | null)[] };
      const ga = new Map<string, { zoneKey: string; ids: number[]; status: number[]; holdUntil: (number | null)[] }>();
      const available = new Map<string, number>();
      for (const s of rows) {
        const status = closed && s.st === 'free' ? 3 : STATUS_CODE[s.st]!;
        if (status === 0) available.set(s.zone_key, (available.get(s.zone_key) ?? 0) + 1);
        if (s.kind === 'ga') {
          let g = ga.get(s.zone_key);
          if (!g) ga.set(s.zone_key, (g = { zoneKey: s.zone_key, ids: [], status: [], holdUntil: [] }));
          g.ids.push(Number(s.id));
          g.status.push(status);
          g.holdUntil.push(s.hold_ms);
          continue;
        }
        seats.ids.push(Number(s.id));
        seats.x.push(s.x ?? 0);
        seats.y.push(s.y ?? 0);
        seats.zone.push(zoneIndex.get(s.zone_key) ?? 0);
        seats.row.push(s.row_label ?? '');
        seats.num.push(s.number ?? 0);
        seats.price.push(s.price);
        seats.status.push(status);
        seats.holdUntil.push(s.hold_ms);
      }
      return {
        eventId: id,
        seq: Number(ev.seq ?? 0),
        serverNow: ev.now.toISOString(),
        tookMs: Math.round(performance.now() - started),
        width: ev.width,
        height: ev.height,
        zones: zones.map((z) => ({ ...z, rect: (z.rect as never) ?? null, available: available.get(z.key) ?? 0 })),
        seats,
        ga: [...ga.values()],
      };
    });
  }

  // ---------------- virtual queue ----------------
  @Roles('buyer')
  @Post('events/:id/queue')
  @HttpCode(200)
  @ApiZodResponse('QueueOut', QueueOut)
  async joinQueue(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    await this.domain.run((tx) => joinQueue(tx, id, user.id));
    return this.queueStatus({ id }, user);
  }

  @OptionalAuth()
  @Get('events/:id/queue')
  @ApiZodResponse('QueueOut', QueueOut)
  async queueStatus(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @MaybeUser() user: AuthUser | null) {
    const d = this.domain.durations;
    // lazy admission tick: any api copy may admit, the advisory lock keeps it exact
    await this.domain.run(async (tx, fx) => {
      const changed = await admitTick(tx, id, d);
      await notifyQueueUsers(tx, fx, id, changed.filter((u) => u !== user?.id), d);
    });
    return this.domain.read(async (tx) => {
      const ev = (await tx.$queryRaw<{ engaged: boolean; now: Date }[]>`
        SELECT queue_engaged AS engaged, now() AS now FROM events WHERE id = ${id}::uuid`)[0];
      if (!ev) throw notFound('Event');
      const view = user ? await queueView(tx, id, user.id, d) : null;
      if (!view) {
        return { status: 'none' as const, position: null, etaSeconds: null, admittedUntil: null, engaged: ev.engaged, required: ev.engaged, serverNow: ev.now.toISOString() };
      }
      return {
        status: view.status,
        position: view.position,
        etaSeconds: view.etaSeconds,
        admittedUntil: view.admittedUntil?.toISOString() ?? null,
        engaged: view.engaged,
        required: view.engaged,
        serverNow: view.serverNow.toISOString(),
      };
    });
  }

  // ---------------- waitlist ----------------
  @Roles('buyer')
  @Post('events/:id/waitlist')
  @ApiZodResponse('WaitlistOut', WaitlistOut, 201)
  async joinWaitlist(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    await this.domain.run((tx) => joinWaitlist(tx, id, user.id));
    return this.waitlist({ id }, user);
  }

  @Roles('buyer')
  @Get('events/:id/waitlist')
  @ApiZodResponse('WaitlistOut', WaitlistOut)
  async waitlist(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    return this.domain.read(async (tx) => {
      const position = await waitlistPosition(tx, id, user.id);
      const offer = (
        await tx.$queryRaw<{ order_id: string; offer_expires_at: Date }[]>`
          SELECT order_id, offer_expires_at FROM waitlist_entries
           WHERE event_id = ${id}::uuid AND user_id = ${user.id}::uuid AND status = 'offered' AND offer_expires_at > now()`
      )[0];
      return {
        joined: position !== null,
        position,
        offer: offer ? { orderId: offer.order_id, expiresAt: offer.offer_expires_at.toISOString() } : null,
      };
    });
  }

  @Roles('buyer')
  @Delete('events/:id/waitlist')
  @ApiZodResponse('WaitlistOut', WaitlistOut)
  async leave(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser, @Body() _body: unknown) {
    await this.domain.run((tx) => leaveWaitlist(tx, id, user.id));
    return { joined: false, position: null, offer: null };
  }
}

