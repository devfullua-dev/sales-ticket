import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { rooms, WS, type SeatChange } from '@tickets/shared';
import { userFromToken, type AuthUser } from '../http/auth';
import { EffectsService } from '../infra/effects.service';
import { PrismaService } from '../infra/prisma.service';

const SubscribeEvent = z.object({ eventId: z.string().uuid(), lastSeq: z.number().int().min(0).optional() });
const SubscribeAdmin = z.object({ eventId: z.string().uuid() });
const MAX_REPLAY = 2000;

type Ack = { ok: boolean; error?: string; serverNow?: string; replayed?: number };

/**
 * Socket.IO on every api copy, joined by the Redis adapter (see main.ts):
 *  - `event:<id>`        public seat changes (anyone may watch a seat map);
 *  - `user:<id>`         private: queue position, order updates, notifications — joined only from a
 *                        verified token, so nobody can listen to another user's room;
 *  - `event-admin:<id>`  organizer of that event only (cancellation progress).
 * Reconnecting clients send the last seen `seq`; missed changes are replayed from Postgres.
 */
@WebSocketGateway({ transports: ['websocket'], cors: { origin: true } })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly log = new Logger('Realtime');

  constructor(
    private readonly prisma: PrismaService,
    private readonly effects: EffectsService,
  ) {}

  afterInit(server: Server): void {
    this.effects.attachServer(server);
  }

  handleConnection(client: Socket): void {
    const token = (client.handshake.auth as { token?: string } | undefined)?.token;
    const user = userFromToken(token);
    client.data.user = user;
    if (user) void client.join(rooms.user(user.id));
  }

  @SubscribeMessage(WS.subscribeEvent)
  async subscribeEvent(@ConnectedSocket() client: Socket, @MessageBody() body: unknown): Promise<Ack> {
    const parsed = SubscribeEvent.safeParse(body);
    if (!parsed.success) return { ok: false, error: 'VALIDATION_ERROR' };
    const { eventId, lastSeq } = parsed.data;
    await client.join(rooms.event(eventId));
    let replayed = 0;
    if (lastSeq !== undefined) {
      const rows = await this.prisma.$queryRaw<{ seq: bigint; payload: SeatChange['seats'] }[]>`
        SELECT seq, payload FROM seat_changes WHERE event_id = ${eventId}::uuid AND seq > ${lastSeq}
         ORDER BY seq LIMIT ${MAX_REPLAY + 1}`;
      if (rows.length > MAX_REPLAY) {
        client.emit(WS.seatsResync, { eventId });
      } else {
        for (const r of rows) client.emit(WS.seats, { seq: Number(r.seq), eventId, seats: r.payload } satisfies SeatChange);
        replayed = rows.length;
      }
    }
    const now = await this.prisma.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    return { ok: true, serverNow: now[0]!.now.toISOString(), replayed };
  }

  @SubscribeMessage(WS.unsubscribeEvent)
  async unsubscribeEvent(@ConnectedSocket() client: Socket, @MessageBody() body: unknown): Promise<Ack> {
    const parsed = SubscribeAdmin.safeParse(body);
    if (!parsed.success) return { ok: false, error: 'VALIDATION_ERROR' };
    await client.leave(rooms.event(parsed.data.eventId));
    return { ok: true };
  }

  @SubscribeMessage(WS.subscribeAdmin)
  async subscribeAdmin(@ConnectedSocket() client: Socket, @MessageBody() body: unknown): Promise<Ack> {
    const user = client.data.user as AuthUser | null;
    if (!user) return { ok: false, error: 'UNAUTHORIZED' };
    const parsed = SubscribeAdmin.safeParse(body);
    if (!parsed.success) return { ok: false, error: 'VALIDATION_ERROR' };
    const ev = await this.prisma.event.findUnique({ where: { id: parsed.data.eventId }, select: { organizerId: true } });
    if (!ev || user.role !== 'organizer' || ev.organizerId !== user.id) {
      this.log.warn(`user ${user.id} denied admin room of ${parsed.data.eventId}`);
      return { ok: false, error: 'FORBIDDEN' };
    }
    await client.join(rooms.eventAdmin(parsed.data.eventId));
    return { ok: true };
  }
}
