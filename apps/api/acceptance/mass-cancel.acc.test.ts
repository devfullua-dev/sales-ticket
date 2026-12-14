/**
 * Acceptance 10 / 11 / 12 at full scale, against the running `docker compose` stack (not in-process):
 *  - an arena event with 10 000 paid orders (one ticket each, real provider records and ledger entries);
 *  - the payment stub in chaos mode (lost / duplicated / delayed / reordered webhooks, every 10th call 503);
 *  - three `worker` containers;
 *  - the organizer cancels → holds and transfers are refused at once;
 *  - mid-way every worker gets `kill -9` and Redis gets `FLUSHALL` (twice: while refunds are created
 *    and while they are sent to the provider), and the cancel is repeated;
 *  - in the end: every order refunded exactly once (here and at the provider), the stub's 20 rps limit
 *    held, progress grew to 10 000, one e-mail per refund, the ledger sums to zero.
 *
 * Run: `docker compose up -d` (full or small seed), then `pnpm test:acceptance`. Takes ~15–25 minutes:
 * 10 000 refunds through a provider that accepts 20 requests per second. The stack is put back
 * (chaos off, one worker) afterwards.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createPrisma, type PrismaClient } from '@tickets/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.ACCEPTANCE_BASE_URL ?? 'http://localhost:8080';
const DB_URL = process.env.ACCEPTANCE_DATABASE_URL ?? 'postgresql://tickets:tickets_dev_password@localhost:15432/tickets';
const MAILPIT = process.env.ACCEPTANCE_MAILPIT_URL ?? 'http://localhost:8025';
const ORDERS = Number(process.env.ACCEPTANCE_ORDERS ?? 10_000);
const ROOT = path.resolve(__dirname, '../../..');
const CHAOS = ['-f', 'docker-compose.yml', '-f', 'docker/compose.chaos.yml'];
const PASSWORD = 'Passw0rd!';

const log = (msg: string) => console.log(`[acceptance ${new Date().toISOString().slice(11, 19)}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function compose(args: string[], files: string[] = ['-f', 'docker-compose.yml']): string {
  return execFileSync('docker', ['compose', ...files, ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

type Res<T> = { status: number; body: T };
async function http<T = Record<string, unknown>>(method: string, url: string, opts: { token?: string; body?: unknown } = {}): Promise<Res<T>> {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function login(email: string): Promise<string> {
  const r = await http<{ token: string }>('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.token;
}

/** Stub counters, read inside the paystub container (nginx is not involved). */
function stubStats(): { chaos: boolean; requests: number; rateLimited: number; unavailable: number } {
  const out = compose(['exec', '-T', 'paystub', 'node', '-e',
    "fetch('http://localhost:4000/stub/health').then(r=>r.text()).then(t=>process.stdout.write(t))"]);
  return JSON.parse(out) as ReturnType<typeof stubStats>;
}

async function waitFor<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, everyMs = 2000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await sleep(everyMs);
  }
}

async function one<T>(db: PrismaClient, sql: string, ...params: unknown[]): Promise<T> {
  return (await db.$queryRawUnsafe<T[]>(sql, ...params))[0]!;
}

/** Kills every worker container with SIGKILL, wipes Redis, then brings three workers back. */
function crash(reason: string): void {
  const ids = compose(['ps', '-q', 'worker']).split(/\s+/).filter(Boolean);
  log(`kill -9 of ${ids.length} worker(s) + FLUSHALL (${reason})`);
  execFileSync('docker', ['kill', '--signal', 'KILL', ...ids], { stdio: 'ignore' });
  compose(['exec', '-T', 'redis', 'redis-cli', 'FLUSHALL']);
  compose(['up', '-d', '--no-deps', '--no-recreate', '--scale', 'worker=3', 'worker']);
}

describe(`mass cancellation of ${ORDERS} orders under chaos, kill -9 and FLUSHALL`, () => {
  let db: PrismaClient;
  let eventId = '';
  const title = `Acceptance mass cancel ${Date.now().toString(36)}`;

  beforeAll(async () => {
    db = createPrisma(DB_URL);
    log('payment stub → chaos mode, worker × 3');
    compose(['up', '-d', '--no-deps', 'paystub'], CHAOS);
    await waitFor('chaos stub', async () => { try { return stubStats().chaos; } catch { return false; } }, (v) => v, 60_000);
    compose(['up', '-d', '--no-deps', '--no-recreate', '--scale', 'worker=3', 'worker']);
  });

  afterAll(async () => {
    log('restoring the stack: chaos off, one worker');
    compose(['up', '-d', '--no-deps', 'paystub']);
    compose(['up', '-d', '--no-deps', '--scale', 'worker=1', 'worker']);
    await db.$disconnect();
  });

  it('every order is refunded exactly once, the provider limit holds, nothing is lost or doubled', async () => {
    // ---------- an arena event with ORDERS paid single-ticket orders ----------
    const arena = await one<{ id: string; email: string; organizer_id: string }>(db, `
      SELECT v.id, u.email, v.organizer_id FROM venues v JOIN users u ON u.id = v.organizer_id
       WHERE v.capacity >= $1 ORDER BY v.capacity DESC, v.created_at LIMIT 1`, ORDERS);
    expect(arena, 'a venue with enough places (the seeded 10 000-place arena)').toBeTruthy();
    const orgToken = await login(arena.email);
    const venue = await http<{ layout: { zones: { key: string }[] } }>('GET', `/api/organizer/venues/${arena.id}`, { token: orgToken });
    const created = await http<{ id: string }>('POST', '/api/organizer/events', {
      token: orgToken,
      body: {
        venueId: arena.id,
        title,
        category: 'rock',
        startsAt: new Date(Date.now() + 30 * 86400e3).toISOString(),
        salesStartAt: new Date(Date.now() - 60e3).toISOString(),
        zonePrices: venue.body.layout.zones.map((z, i) => ({ zoneKey: z.key, price: 50_000 + i * 25_000 })),
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    eventId = created.body.id;
    expect((await http('POST', `/api/organizer/events/${eventId}/publish`, { token: orgToken })).status).toBeLessThan(300);

    const started = Date.now();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE acc_orders ON COMMIT DROP AS
        SELECT s.id AS seat_id, s.price, greatest(round(s.price * 0.05), 2000)::int AS fee,
               gen_random_uuid() AS order_id, gen_random_uuid() AS payment_id, b.id AS user_id,
               now() - interval '1 hour' AS paid_at
          FROM (SELECT id, price, row_number() OVER (ORDER BY id) AS n FROM event_seats
                 WHERE event_id = $1::uuid AND state = 'free' ORDER BY id LIMIT $2) s
          JOIN (SELECT id, row_number() OVER (ORDER BY email) AS n FROM users WHERE role = 'buyer') b ON b.n = s.n`, eventId, ORDERS);
      await tx.$executeRawUnsafe(`
        INSERT INTO orders (id, user_id, event_id, status, hold_expires_at, subtotal, discount, service_fee, total, paid_amount,
                            refunded_amount, created_at, updated_at, paid_at, closed_at)
        SELECT order_id, user_id, $1::uuid, 'paid', paid_at, price, 0, fee, price + fee, price + fee, 0, paid_at, paid_at, paid_at, paid_at
          FROM acc_orders`, eventId);
      await tx.$executeRawUnsafe(`
        INSERT INTO order_items (order_id, event_seat_id, price, discount, fee) SELECT order_id, seat_id, price, 0, fee FROM acc_orders`);
      await tx.$executeRawUnsafe(`
        INSERT INTO tickets (order_id, event_id, event_seat_id, owner_id, nonce, paid_price, fee, created_at, updated_at)
        SELECT order_id, $1::uuid, seat_id, user_id, substr(md5(random()::text), 1, 10), price, fee, paid_at, paid_at FROM acc_orders`, eventId);
      await tx.$executeRawUnsafe(`UPDATE event_seats s SET state = 'sold' FROM acc_orders a WHERE a.seat_id = s.id`);
      await tx.$executeRawUnsafe(`UPDATE events SET sold_count = (SELECT count(*) FROM acc_orders) WHERE id = $1::uuid`, eventId);
      await tx.$executeRawUnsafe(`
        INSERT INTO payments (id, order_id, provider_payment_id, amount, status, created_at, updated_at, processed_at)
        SELECT payment_id, order_id, 'pay_acc_' || replace(payment_id::text, '-', ''), price + fee, 'succeeded', paid_at, paid_at, paid_at
          FROM acc_orders`);
      await tx.$executeRawUnsafe(`
        INSERT INTO paystub_payments (id, merchant_ref, amount, refunded_amount, status, callback_url, return_url, idempotency_key, created_at, updated_at)
        SELECT 'pay_acc_' || replace(payment_id::text, '-', ''), payment_id::text, price + fee, 0, 'succeeded', 'acceptance', 'acceptance',
               payment_id::text, paid_at, paid_at
          FROM acc_orders`);
      // one balanced payment_captured transaction per order; balance triggers stay on
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE acc_ltx ON COMMIT DROP AS
        SELECT nextval(pg_get_serial_sequence('ledger_transactions', 'id')) AS tx_id, a.* FROM acc_orders a`);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_transactions (id, kind, idempotency_key, order_id, event_id, organizer_id, created_at)
        SELECT tx_id, 'payment_captured', 'payment_captured:' || payment_id, order_id, $1::uuid, $2::uuid, paid_at FROM acc_ltx`,
        eventId, arena.organizer_id);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_entries (transaction_id, account_id, amount, kind, created_at)
        SELECT l.tx_id, a.id, v.amount, 'payment_captured', l.paid_at
          FROM acc_ltx l
          CROSS JOIN LATERAL (VALUES ('provider_cash', (l.price + l.fee)::bigint),
                                     ('org_payable:' || $1::text, -l.price::bigint),
                                     ('service_fees', -l.fee::bigint)) v(code, amount)
          JOIN ledger_accounts a ON a.code = v.code`, arena.organizer_id);
    }, { timeout: 600_000, maxWait: 60_000 });
    const made = await one<{ n: bigint; paid: bigint }>(db, `SELECT count(*) AS n, sum(paid_amount) AS paid FROM orders WHERE event_id = $1::uuid`, eventId);
    expect(Number(made.n)).toBe(ORDERS);
    const paidTotal = Number(made.paid);
    log(`${ORDERS} paid orders created in ${Math.round((Date.now() - started) / 1000)} s`);

    // a buyer of this event and a free buyer, for "sales and transfers stop at once"
    const holder = await one<{ email: string; ticket_id: bigint }>(db, `
      SELECT u.email, t.id AS ticket_id FROM tickets t JOIN users u ON u.id = t.owner_id WHERE t.event_id = $1::uuid LIMIT 1`, eventId);
    const outsider = await one<{ email: string }>(db, `
      SELECT email FROM users WHERE role = 'buyer' AND id NOT IN (SELECT user_id FROM orders WHERE event_id = $1::uuid) LIMIT 1`, eventId);
    const [holderToken, outsiderToken] = [await login(holder.email), await login(outsider.email)];
    const freeSeat = await one<{ id: bigint } | undefined>(db, `SELECT id FROM event_seats WHERE event_id = $1::uuid AND state = 'free' LIMIT 1`, eventId);
    const stub0 = stubStats();

    // ---------- cancel ----------
    const cancel = await http<{ total: number; refunded: number; status: string }>('POST', `/api/organizer/events/${eventId}/cancel`, { token: orgToken });
    expect(cancel.status).toBe(200);
    expect(cancel.body.total).toBe(ORDERS);
    log('event cancelled');

    if (freeSeat) {
      const hold = await http<{ error: { code: string } }>('POST', `/api/events/${eventId}/holds`, { token: outsiderToken, body: { seatIds: [Number(freeSeat.id)] } });
      expect(hold.status).toBe(409);
      expect(hold.body.error.code).toBe('EVENT_NOT_ON_SALE');
    }
    const transfer = await http('POST', `/api/tickets/${holder.ticket_id}/transfer`, { token: holderToken, body: { email: outsider.email } });
    expect(transfer.status).toBe(409);

    // ---------- crash while refunds are being created, then again while they are being sent ----------
    const progress: number[] = [];
    const watch = setInterval(() => {
      void http<{ refunded: number }>('GET', `/api/organizer/events/${eventId}/cancellation`, { token: orgToken })
        .then((r) => { if (r.status === 200) progress.push(r.body.refunded); })
        .catch(() => undefined);
    }, 1000);
    try {
      const count = (sql: string) => async () => Number((await one<{ n: bigint }>(db, sql, eventId)).n);
      const createdRefunds = count(`SELECT count(*) AS n FROM refunds WHERE event_id = $1::uuid AND reason = 'event_cancelled'`);
      const settled = count(`SELECT count(*) AS n FROM refunds WHERE event_id = $1::uuid AND reason = 'event_cancelled' AND status = 'succeeded'`);

      await waitFor('mass-cancel to be under way', createdRefunds, (n) => n >= Math.floor(ORDERS * 0.3), 300_000, 200);
      expect(await createdRefunds()).toBeLessThan(ORDERS); // the crash really happens mid-way
      crash(`${await createdRefunds()} of ${ORDERS} refunds created`);
      const again = await http<{ total: number }>('POST', `/api/organizer/events/${eventId}/cancel`, { token: orgToken });
      expect(again.status).toBe(200);
      expect(again.body.total).toBe(ORDERS);

      await waitFor('refunds to reach the provider', settled, (n) => n >= Math.floor(ORDERS * 0.3), 1_200_000, 2000);
      crash(`${await settled()} of ${ORDERS} refunds settled`);

      await waitFor('every refund to be settled', settled, (n) => n >= ORDERS, 2_400_000, 5000);
      await waitFor(
        'cancellation to complete',
        () => http<{ status: string; refunded: number }>('GET', `/api/organizer/events/${eventId}/cancellation`, { token: orgToken }),
        (r) => r.body.status === 'completed' && r.body.refunded === ORDERS,
        300_000,
      );
    } finally {
      clearInterval(watch);
    }
    log(`all ${ORDERS} refunds settled in ${Math.round((Date.now() - started) / 60000)} min`);

    // ---------- exactly once, here and at the provider ----------
    const perOrder = await one<{ orders: bigint; refunds: bigint; max_per_order: number; amount: bigint; pending: bigint }>(db, `
      SELECT count(DISTINCT order_id) AS orders, count(*) AS refunds, max(c) AS max_per_order, sum(s) AS amount,
             (SELECT count(*) FROM refunds WHERE event_id = $1::uuid AND status <> 'succeeded') AS pending
        FROM (SELECT order_id, count(*) AS c, sum(amount) AS s FROM refunds WHERE event_id = $1::uuid GROUP BY order_id) x`, eventId);
    expect(Number(perOrder.orders)).toBe(ORDERS);
    expect(Number(perOrder.refunds)).toBe(ORDERS);
    expect(Number(perOrder.max_per_order)).toBe(1);
    expect(Number(perOrder.amount)).toBe(paidTotal); // 100 % including the service fee
    expect(Number(perOrder.pending)).toBe(0);

    const provider = await one<{ refunds: bigint; amount: bigint; max_per_payment: number; overpaid: bigint }>(db, `
      SELECT count(*) AS refunds, sum(r.amount) AS amount, max(c.n) AS max_per_payment,
             (SELECT count(*) FROM paystub_payments p WHERE p.id LIKE 'pay_acc_%' AND p.refunded_amount > p.amount) AS overpaid
        FROM paystub_refunds r
        JOIN paystub_payments p ON p.id = r.payment_id
        JOIN payments lp ON lp.provider_payment_id = p.id
        JOIN orders o ON o.id = lp.order_id AND o.event_id = $1::uuid
        JOIN LATERAL (SELECT count(*) AS n FROM paystub_refunds r2 WHERE r2.payment_id = p.id) c ON true`, eventId);
    expect(Number(provider.refunds)).toBe(ORDERS);
    expect(Number(provider.amount)).toBe(paidTotal);
    expect(Number(provider.max_per_payment)).toBe(1);
    expect(Number(provider.overpaid)).toBe(0);

    // the stub accepted at most 20 requests in any second (its own sliding window answers 429 above that)
    const peak = await one<{ peak: bigint }>(db, `
      SELECT coalesce(max(n), 0) AS peak FROM (
        SELECT date_trunc('second', r.created_at) AS s, count(*) AS n FROM paystub_refunds r
          JOIN payments lp ON lp.provider_payment_id = r.payment_id JOIN orders o ON o.id = lp.order_id AND o.event_id = $1::uuid
         GROUP BY 1) x`, eventId);
    expect(Number(peak.peak)).toBeLessThanOrEqual(20);
    const stub1 = stubStats();
    log(`stub: ${stub1.requests - stub0.requests} requests, ${stub1.rateLimited - stub0.rateLimited} × 429, ${stub1.unavailable - stub0.unavailable} × 503 (chaos)`);

    // tickets are dead, orders closed
    const left = await one<{ valid: bigint; open: bigint }>(db, `
      SELECT (SELECT count(*) FROM tickets WHERE event_id = $1::uuid AND status = 'valid') AS valid,
             (SELECT count(*) FROM orders WHERE event_id = $1::uuid AND status <> 'refunded') AS open`, eventId);
    expect(Number(left.valid)).toBe(0);
    expect(Number(left.open)).toBe(0);

    // progress was visible while it ran, grew monotonically and reached the end
    expect(progress.length).toBeGreaterThan(10);
    for (let i = 1; i < progress.length; i++) expect(progress[i]!).toBeGreaterThanOrEqual(progress[i - 1]!);

    // one e-mail per refund, delivered once
    const emails = await waitFor(
      'refund e-mails to be sent',
      () => one<{ total: bigint; sent: bigint }>(db, `
        SELECT count(*) AS total, count(*) FILTER (WHERE status = 'sent') AS sent FROM emails
         WHERE template = 'refund' AND payload->>'orderId' IN (SELECT id::text FROM orders WHERE event_id = $1::uuid)`, eventId),
      (e) => Number(e.sent) >= ORDERS,
      900_000,
      5000,
    );
    expect(Number(emails.total)).toBe(ORDERS);
    const mailbox = (await (await fetch(`${MAILPIT}/api/v1/search?limit=1&query=${encodeURIComponent(`subject:"Refund: ${title}"`)}`)).json()) as {
      messages_count: number;
    };
    expect(mailbox.messages_count).toBe(ORDERS);

    // money: every transaction balanced, the whole ledger sums to zero, nothing stuck at the provider
    const ledger = await one<{ total: bigint; unbalanced: bigint }>(db, `
      SELECT (SELECT coalesce(sum(amount), 0) FROM ledger_entries) AS total,
             (SELECT count(*) FROM (SELECT transaction_id FROM ledger_entries GROUP BY 1 HAVING sum(amount) <> 0) u) AS unbalanced`);
    expect(Number(ledger.total)).toBe(0);
    expect(Number(ledger.unbalanced)).toBe(0);
    const issues = await one<{ n: bigint }>(db, `
      SELECT count(*) AS n FROM reconciliation_issues WHERE resolved_at IS NULL
         AND entity_id IN (SELECT id::text FROM refunds WHERE event_id = $1::uuid)`, eventId);
    expect(Number(issues.n)).toBe(0);
  });
});
