import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { checkIn, checkinStats, forbidden, loadConfig, notFound, type Tx } from '@tickets/core';
import { CheckinInput, IdParam } from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { CheckinEventsOut, CheckinOut, CheckinStatsOut } from '../http/schemas';
import { ApiZodBody, ApiZodResponse, ZodPipe } from '../http/zod';
import { DomainService } from '../infra/domain.service';

/** A controller works only with events assigned to them (the organizer may also scan their own events). */
async function assertGateAccess(tx: Tx, user: AuthUser, eventId: string): Promise<{ title: string; starts_at: Date }> {
  const ev = (
    await tx.$queryRaw<{ title: string; starts_at: Date; organizer_id: string; assigned: boolean }[]>`
      SELECT e.title, e.starts_at, e.organizer_id,
             EXISTS (SELECT 1 FROM event_controllers c WHERE c.event_id = e.id AND c.user_id = ${user.id}::uuid) AS assigned
        FROM events e WHERE e.id = ${eventId}::uuid`
  )[0];
  if (!ev) throw notFound('Event');
  const allowed = (user.role === 'controller' && ev.assigned) || (user.role === 'organizer' && ev.organizer_id === user.id);
  if (!allowed) throw forbidden('You are not assigned to this event');
  return ev;
}

@ApiTags('checkin')
@ApiErrors()
@Roles('controller', 'organizer')
@Controller('checkin')
export class CheckinController {
  constructor(private readonly domain: DomainService) {}

  @Get('events')
  @ApiZodResponse('CheckinEventsOut', CheckinEventsOut)
  async events(@CurrentUser() user: AuthUser) {
    const rows = await this.domain.prisma.$queryRaw<{ id: string; title: string; starts_at: Date }[]>`
      SELECT e.id, e.title, e.starts_at FROM events e
       WHERE (EXISTS (SELECT 1 FROM event_controllers c WHERE c.event_id = e.id AND c.user_id = ${user.id}::uuid)
              OR e.organizer_id = ${user.id}::uuid)
         AND e.status IN ('on_sale', 'sold_out', 'rescheduled', 'finished')
         AND e.starts_at > now() - interval '12 hours'
       ORDER BY e.starts_at, e.id LIMIT 100`;
    // today's doors first; any other assigned event opens directly via /checkin?event=<id>
    return { items: rows.map((r) => ({ eventId: r.id, title: r.title, startsAt: r.starts_at.toISOString() })) };
  }

  @Get(':id')
  @ApiZodResponse('CheckinStatsOut', CheckinStatsOut)
  async stats(@Param(new ZodPipe(IdParam)) { id }: { id: string }, @CurrentUser() user: AuthUser) {
    return this.domain.read(async (tx) => {
      const ev = await assertGateAccess(tx, user, id);
      return { eventId: id, title: ev.title, startsAt: ev.starts_at.toISOString(), ...(await checkinStats(tx, id)) };
    });
  }

  @Post(':id')
  @HttpCode(200)
  @ApiZodBody('CheckinInput', CheckinInput)
  @ApiZodResponse('CheckinOut', CheckinOut)
  async scan(
    @Param(new ZodPipe(IdParam)) { id }: { id: string },
    @Body(new ZodPipe(CheckinInput)) body: z.infer<typeof CheckinInput>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.domain.run(async (tx) => {
      await assertGateAccess(tx, user, id);
      const r = await checkIn(tx, loadConfig().QR_SECRET, { id: user.id, role: user.role as 'controller' | 'organizer' }, id, body.code, body.gate);
      return {
        result: r.result,
        ticketId: r.ticketId,
        seat: r.seat,
        checkedInAt: r.checkedInAt?.toISOString() ?? null,
        gate: r.gate,
        stats: await checkinStats(tx, id),
      };
    });
  }
}
