import type { INestApplication } from '@nestjs/common';
import { io, type Socket } from 'socket.io-client';
import {
  clearLedgerCache,
  createEvent,
  createPrisma,
  createVenue,
  Effects,
  loadConfig,
  type PrismaClient,
  publishEvent,
  resetConfigCache,
  signToken,
  withTx,
} from '@tickets/core';
import type { VenueLayoutInput } from '@tickets/shared';
import { createApp } from '../src/main';
import { createStubApp } from '../src/stub/main';

export const API_A = 'http://localhost:3201';
export const API_B = 'http://localhost:3202';
export const STUB = 'http://localhost:4201';

export type Stack = { db: PrismaClient; apps: INestApplication[]; close: () => Promise<void> };

/** Two api copies (A: 3201, B: 3202, joined through Redis) and the payment stub, in this process. */
export async function startStack(): Promise<Stack> {
  resetConfigCache();
  clearLedgerCache();
  const db = createPrisma();
  const a = await createApp({ docs: false, logger: false });
  await a.listen(3201, '127.0.0.1');
  const b = await createApp({ docs: false, logger: false });
  await b.listen(3202, '127.0.0.1');
  const stub = await createStubApp({ logger: false });
  await stub.listen(4201, '127.0.0.1');
  const apps = [a, b, stub];
  return {
    db,
    apps,
    close: async () => {
      for (const app of apps) await app.close().catch(() => undefined);
      await db.$disconnect();
    },
  };
}

export type TestUser = { id: string; email: string; role: 'buyer' | 'organizer' | 'controller' | 'finance'; token: string };

let seq = 0;
const runId = Date.now().toString(36);

export async function makeUsers(db: PrismaClient, role: TestUser['role'], n: number): Promise<TestUser[]> {
  const base = seq;
  seq += n; // reserved before the await: parallel callers never collide
  const rows = await db.$queryRaw<{ id: string; email: string }[]>`
    INSERT INTO users (email, name, role, password_hash)
    SELECT ${role} || '-' || ${runId} || '-' || (${base} + g) || '@it.local', ${role} || ' ' || g, ${role}::"Role", 'not-a-login'
      FROM generate_series(1, ${n}) g
    RETURNING id, email`;
  const secret = loadConfig().JWT_SECRET;
  return rows.map((r) => ({ ...r, role, token: signToken(secret, { sub: r.id, role, email: r.email }) }));
}
export const makeUser = async (db: PrismaClient, role: TestUser['role']) => (await makeUsers(db, role, 1))[0]!;

/** A small hall: seated rows (`rows` × `perRow`) plus an optional dance floor. */
export function smallLayout(opts: { rows?: number; perRow?: number; ga?: number } = {}): VenueLayoutInput {
  const rows = opts.rows ?? 4;
  const perRow = opts.perRow ?? 10;
  const zones: VenueLayoutInput['zones'] = [
    {
      key: 'hall',
      name: 'Hall',
      kind: 'seated',
      color: '#6366f1',
      rows: Array.from({ length: rows }, (_, r) => ({ label: String(r + 1), x: 20, y: 100 + r * 20, count: perRow, step: 15, skip: [] })),
    },
  ];
  if (opts.ga) zones.push({ key: 'floor', name: 'Floor', kind: 'ga', color: '#f97316', rows: [], capacity: opts.ga, rect: { x: 20, y: 10, w: 200, h: 60 } });
  return { name: `IT Hall ${++seq}`, city: 'Kyiv', width: 400, height: 100 + rows * 20 + 40, zones };
}

export type EventOpts = {
  layout?: VenueLayoutInput;
  price?: number;
  startsInSeconds?: number;
  perUserLimit?: number;
  queueThreshold?: number;
  queueCapacity?: number;
  publish?: boolean;
};

/** Creates venue + event (on sale now) for an organizer; returns ids and seat ids in order. */
export async function makeEvent(db: PrismaClient, organizer: TestUser, opts: EventOpts = {}) {
  const layout = opts.layout ?? smallLayout();
  const startsAt = new Date(Date.now() + (opts.startsInSeconds ?? 30 * 24 * 3600) * 1000);
  const eventId = await withTx(db, async (tx) => {
    const venueId = await createVenue(tx, organizer.id, layout);
    const id = await createEvent(tx, organizer.id, {
      venueId,
      title: `IT event ${seq}`,
      description: '',
      category: 'rock',
      startsAt,
      salesStartAt: new Date(Date.now() - 60_000),
      perUserLimit: opts.perUserLimit ?? 6,
      zonePrices: layout.zones.map((z) => ({ zoneKey: z.key, price: opts.price ?? 100_000 })),
      queueThreshold: opts.queueThreshold ?? 100_000,
      queueCapacity: opts.queueCapacity ?? 200,
    });
    if (opts.publish !== false) await publishEvent(tx, organizer.id, id);
    return id;
  });
  const seats = await db.$queryRaw<{ id: bigint; kind: string }[]>`SELECT id, kind::text FROM event_seats WHERE event_id = ${eventId}::uuid ORDER BY id`;
  return {
    eventId,
    seatIds: seats.filter((s) => s.kind === 'seated').map((s) => Number(s.id)),
    gaIds: seats.filter((s) => s.kind === 'ga').map((s) => Number(s.id)),
  };
}

export type Res<T = Record<string, unknown>> = { status: number; body: T & { error?: { code: string; message: string; details?: unknown } } };

export async function http<T = Record<string, unknown>>(
  method: string,
  url: string,
  opts: { token?: string; body?: unknown; key?: string; base?: string; raw?: string; headers?: Record<string, string> } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key) headers['idempotency-key'] = opts.key;
  if (opts.body !== undefined || opts.raw !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${opts.base ?? API_A}${url}`, {
    method,
    headers,
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    redirect: 'manual',
  });
  const text = await res.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { text };
  }
  return { status: res.status, body: body as Res<T>['body'] };
}

/** Buyer flow over HTTP: hold → checkout → (optionally) press "Success" on the stub's page. */
export async function buy(user: TestUser, eventId: string, seatIds: number[], opts: { pay?: boolean; promo?: string } = { pay: true }) {
  const hold = await http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: user.token, body: { seatIds } });
  if (hold.status !== 201 && hold.status !== 200) throw new Error(`hold failed: ${JSON.stringify(hold.body)}`);
  const orderId = hold.body.orderId;
  if (opts.promo) {
    const p = await http('POST', `/api/orders/${orderId}/promo`, { token: user.token, body: { code: opts.promo } });
    if (p.status !== 200 && p.status !== 201) throw new Error(`promo failed: ${JSON.stringify(p.body)}`);
  }
  const co = await http<{ payUrl: string; paymentId: string }>('POST', `/api/orders/${orderId}/checkout`, { token: user.token, body: { locale: 'uk' } });
  if (co.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(co.body)}`);
  const providerId = co.body.payUrl.split('/').pop()!;
  if (opts.pay !== false) await stubAction(providerId, 'succeed');
  return { orderId, paymentId: co.body.paymentId, providerId };
}

export async function stubAction(providerPaymentId: string, action: 'succeed' | 'fail' | 'close'): Promise<void> {
  await fetch(`${STUB}/stub/pay/${providerPaymentId}/${action}`, { method: 'POST', redirect: 'manual' });
}

export async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000, stepMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: T = await fn();
  while (!ok(last)) {
    if (Date.now() > end) throw new Error(`timed out; last value: ${JSON.stringify(last, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    await new Promise((r) => setTimeout(r, stepMs));
    last = await fn();
  }
  return last;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function orderStatus(db: PrismaClient, orderId: string): Promise<string> {
  return (await db.$queryRaw<{ s: string }[]>`SELECT status::text AS s FROM orders WHERE id = ${orderId}::uuid`)[0]!.s;
}

export async function ledgerSum(db: PrismaClient): Promise<number> {
  return Number((await db.$queryRaw<{ s: bigint | null }[]>`SELECT sum(amount) AS s FROM ledger_entries`)[0]!.s ?? 0);
}

export function socket(base: string, token?: string): Promise<Socket> {
  const s = io(base, { transports: ['websocket'], auth: { token }, forceNew: true });
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

export const noEffects = () => new Effects();
