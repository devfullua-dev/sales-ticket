import { PrismaClient } from '@prisma/client';
import { arenaLayout, CATEGORIES, expandLayout, layoutCapacity, type VenueLayoutInput } from '@tickets/shared';
import { hashPassword } from '../auth';

/**
 * Idempotent seed. Everything is generated set-based inside Postgres (generate_series / INSERT … SELECT)
 * in a single transaction, so a crash leaves nothing half-done and a re-run is a no-op (system_state marker).
 *
 * full:  50 000 users, 30 venues (one 10 000-place arena with a dance floor), 2 000 events
 *        (20 of them start sales 10 minutes after seeding), ~1 000 000 sold tickets with payments,
 *        provider records and balanced ledger entries.
 * small: same shape, ~1% of the volume (CI / e2e).
 */

export const SEED_PASSWORD = 'Passw0rd!';

type Scale = { users: number; venues: number; events: number; soldPctMin: number; soldPctMax: number };
const SCALES: Record<string, Scale> = {
  full: { users: 50_000, venues: 30, events: 2_000, soldPctMin: 25, soldPctMax: 70 },
  small: { users: 500, venues: 6, events: 40, soldPctMin: 10, soldPctMax: 40 },
};

const CITIES = ['Kyiv', 'Lviv', 'Odesa', 'Kharkiv', 'Dnipro', 'Warsaw', 'Krakow', 'Vinnytsia', 'Poltava', 'Uzhhorod'];
const ARTISTS = ['Okean Elzy', 'Jamala', 'Go_A', 'DakhaBrakha', 'ONUKA', 'Kalush', 'The Hardkiss', 'Bumbox', 'Antytila', 'Mad Heads',
  'Tina Karol', 'Skryabin', 'Vopli Vidopliassova', 'Boombox Duo', 'Kozak System', 'Jazz Quartet', 'Symphony Night', 'Electro Pulse',
  'Hip-Hop Arena', 'Folk Fest'];

function smallVenue(i: number): VenueLayoutInput {
  const rowsCount = 10 + ((i * 7) % 30); // 10..39 rows
  const perRow = 20 + ((i * 11) % 31); // 20..50 seats
  const hasFloor = i % 4 === 0;
  const zones: VenueLayoutInput['zones'] = [];
  const half = Math.ceil(rowsCount / 3);
  const mkRows = (from: number, to: number, y0: number) =>
    Array.from({ length: to - from }, (_, k) => ({ label: String(from + k + 1), x: 40, y: y0 + k * 14, count: perRow, step: 14, skip: [] }));
  if (hasFloor) {
    zones.push({ key: 'floor', name: 'Dance floor', kind: 'ga', color: '#f59e0b', rows: [], capacity: 100 + (i % 5) * 60, rect: { x: 40, y: 20, w: perRow * 14, h: 80 } });
  }
  const top = hasFloor ? 120 : 30;
  zones.push({ key: 'front', name: 'Front', kind: 'seated', color: '#db2777', rows: mkRows(0, half, top) });
  zones.push({ key: 'main', name: 'Main', kind: 'seated', color: '#6366f1', rows: mkRows(half, rowsCount, top + half * 14 + 20) });
  return {
    name: `${CITIES[i % CITIES.length]} Hall ${i + 1}`,
    city: CITIES[i % CITIES.length]!,
    width: 80 + perRow * 14,
    height: top + rowsCount * 14 + 80,
    zones,
  };
}

export async function seed(db: PrismaClient, scaleName = process.env.SEED_SCALE ?? 'full'): Promise<boolean> {
  const scale = SCALES[scaleName] ?? SCALES.full!;
  const done = await db.$queryRaw<{ key: string }[]>`SELECT key FROM system_state WHERE key = 'seed'`;
  if (done.length > 0) {
    console.log('[seed] already seeded — skipping');
    return false;
  }
  const started = Date.now();
  const pwd = hashPassword(SEED_PASSWORD, 'seed-static-salt');
  const venues: VenueLayoutInput[] = [arenaLayout(), ...Array.from({ length: scale.venues - 1 }, (_, i) => smallVenue(i + 1))];

  await db.$transaction(
    async (tx) => {
      // bulk load: skip per-row triggers (ledger balances / daily aggregates are rebuilt set-based below)
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRawUnsafe(`SET LOCAL synchronous_commit = off`);

      // ---------------- users ----------------
      // organizer1..5, controller1..10, finance1..2, buyer1..N
      await tx.$executeRaw`
        INSERT INTO users (id, email, password_hash, name, role)
        SELECT gen_random_uuid(), email, ${pwd}, name, role::"Role" FROM (
          SELECT 'organizer' || g || '@tickets.local' AS email, 'Organizer ' || g AS name, 'organizer' AS role, g AS ord FROM generate_series(1, 5) g
          UNION ALL SELECT 'controller' || g || '@tickets.local', 'Controller ' || g, 'controller', 100 + g FROM generate_series(1, 10) g
          UNION ALL SELECT 'finance' || g || '@tickets.local', 'Finance ' || g, 'finance', 200 + g FROM generate_series(1, 2) g
          UNION ALL SELECT 'buyer' || g || '@tickets.local', 'Buyer ' || g, 'buyer', 1000 + g FROM generate_series(1, ${scale.users - 17}) g
        ) u ORDER BY ord`;
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_buyers ON COMMIT DROP AS
        SELECT row_number() OVER (ORDER BY created_at, email) - 1 AS n, id FROM users WHERE role = 'buyer'`);
      await tx.$executeRawUnsafe(`CREATE INDEX ON seed_buyers (n)`);
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_orgs ON COMMIT DROP AS
        SELECT row_number() OVER (ORDER BY email) - 1 AS n, id FROM users WHERE role = 'organizer'`);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_accounts (code, kind, organizer_id)
        SELECT 'org_payable:' || id, 'liability', id FROM users WHERE role = 'organizer' ON CONFLICT (code) DO NOTHING`);

      // ---------------- venues and their places ----------------
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_places (venue_n int, zone_key text, kind text, row_label text, number int, x int, y int) ON COMMIT DROP`);
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE seed_venues (n int, id uuid) ON COMMIT DROP`);
      for (const [n, layout] of venues.entries()) {
        const org = n % 5;
        const v = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO venues (organizer_id, name, city, width, height, layout, capacity)
          SELECT id, ${layout.name}, ${layout.city}, ${layout.width}, ${layout.height}, ${JSON.stringify(layout)}::jsonb, ${layoutCapacity(layout)}
            FROM seed_orgs WHERE n = ${org} RETURNING id`;
        await tx.$executeRaw`INSERT INTO seed_venues VALUES (${n}, ${v[0]!.id}::uuid)`;
        const places = expandLayout(layout);
        await tx.$executeRaw`
          INSERT INTO seed_places
          SELECT ${n}, z, k, r, num, x, y
            FROM unnest(${places.map((p) => p.zoneKey)}::text[], ${places.map((p) => p.kind)}::text[], ${places.map((p) => p.row)}::text[],
                        ${places.map((p) => p.number)}::int[], ${places.map((p) => p.x)}::int[], ${places.map((p) => p.y)}::int[])
                 AS t(z, k, r, num, x, y)`;
      }
      // zone base prices (kopecks) by venue and zone
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_zone_price ON COMMIT DROP AS
        SELECT DISTINCT p.venue_n, p.zone_key, p.kind,
               (CASE p.zone_key WHEN 'vip' THEN 450000 WHEN 'front' THEN 250000 WHEN 'floor' THEN 180000
                                WHEN 'parterre' THEN 200000 WHEN 'balcony' THEN 90000 ELSE 120000 END
                + (p.venue_n % 7) * 5000) AS price
          FROM seed_places p`);

      // ---------------- events ----------------
      // Arena (venue 0) hosts every 50th event. ~12% are in the past (finished / paid out),
      // 20 start sales 10 minutes from now, the rest are on sale in the next 6 months.
      const soon = 23; // → 21 events
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_events ON COMMIT DROP AS
        SELECT g AS n, gen_random_uuid() AS id,
               CASE WHEN g % 50 = 0 THEN 0 ELSE 1 + (g % ${scale.venues - 1}) END AS venue_n,
               CASE
                 WHEN g % 8 = 0 THEN now() - make_interval(days => 4 + (g % 80))         -- past: paid out
                 WHEN g % 97 = 0 THEN now() - interval '1 day'                           -- past: finished, payout due soon
                 ELSE now() + make_interval(days => 3 + (g % 180), hours => g % 12)
               END AS starts_at,
               (g <= ${soon} AND g % 8 <> 0 AND g % 97 <> 0) AS sales_soon,
               ${scale.soldPctMin} + (g * 37) % (${scale.soldPctMax - scale.soldPctMin} + 1) AS sold_pct
          FROM generate_series(1, ${scale.events}) g`);
      await tx.$executeRawUnsafe(`
        INSERT INTO events (id, organizer_id, venue_id, title, description, category, city, starts_at, sales_start_at,
                            status, per_user_limit, min_price, max_price, capacity, created_at)
        SELECT e.id, v.organizer_id, v.id,
               (ARRAY[${ARTISTS.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')}])[1 + e.n % ${ARTISTS.length}]
                 || CASE WHEN e.n % 3 = 0 THEN ' — Live' WHEN e.n % 3 = 1 THEN ' Tour ' || (2026 + e.n % 2) ELSE ' Concert' END
                 || ' #' || e.n,
               'Seeded concert number ' || e.n,
               (ARRAY[${CATEGORIES.map((c) => `'${c}'`).join(',')}])[1 + e.n % ${CATEGORIES.length}],
               v.city, e.starts_at,
               CASE WHEN e.sales_soon THEN now() + interval '10 minutes' ELSE least(e.starts_at - interval '1 day', now() - interval '60 days') END,
               (CASE WHEN e.starts_at < now() - interval '3 days' AND e.n % 8 = 0 THEN 'paid_out'
                     WHEN e.starts_at < now() THEN 'finished'
                     ELSE 'on_sale' END)::"EventStatus",
               6,
               (SELECT min(price) FROM seed_zone_price z WHERE z.venue_n = e.venue_n),
               (SELECT max(price) FROM seed_zone_price z WHERE z.venue_n = e.venue_n),
               v.capacity,
               least(e.starts_at, now()) - interval '90 days'
          FROM seed_events e JOIN seed_venues sv ON sv.n = e.venue_n JOIN venues v ON v.id = sv.id`);
      await tx.$executeRawUnsafe(`
        INSERT INTO event_zones (event_id, key, name, kind, color, price, capacity, rect)
        SELECT e.id, z->>'key', z->>'name', (z->>'kind')::"ZoneKind", z->>'color', zp.price,
               CASE WHEN z->>'kind' = 'ga' THEN (z->>'capacity')::int
                    ELSE (SELECT coalesce(sum((r->>'count')::int), 0) FROM jsonb_array_elements(z->'rows') r) END,
               z->'rect'
          FROM seed_events e JOIN seed_venues sv ON sv.n = e.venue_n JOIN venues v ON v.id = sv.id
          CROSS JOIN LATERAL jsonb_array_elements(v.layout->'zones') z
          JOIN seed_zone_price zp ON zp.venue_n = e.venue_n AND zp.zone_key = z->>'key'`);
      console.log(`[seed] users/venues/events in ${Math.round((Date.now() - started) / 1000)}s`);

      // ---------------- places per event ----------------
      await tx.$executeRawUnsafe(`
        INSERT INTO event_seats (event_id, zone_key, kind, row_label, number, x, y, price, state)
        SELECT e.id, p.zone_key, p.kind::"ZoneKind", p.row_label, p.number, p.x, p.y, zp.price,
               CASE WHEN p.kind = 'seated' AND p.row_label IN ('1') AND p.number <= 2 AND e.n % 5 = 0 THEN 'blocked' ELSE 'free' END::"SeatState"
          FROM seed_events e
          JOIN seed_places p ON p.venue_n = e.venue_n
          JOIN seed_zone_price zp ON zp.venue_n = e.venue_n AND zp.zone_key = p.zone_key
         ORDER BY e.n, p.zone_key, p.row_label, p.number`);
      console.log(`[seed] event places in ${Math.round((Date.now() - started) / 1000)}s`);

      // ---------------- sold places → orders of up to 3 ----------------
      // Events whose sales start soon have nothing sold yet.
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_sold ON COMMIT DROP AS
        SELECT s.id AS seat_id, s.event_id, s.price, e.n AS event_n, e.starts_at,
               (row_number() OVER (PARTITION BY s.event_id ORDER BY s.id) - 1) / 3 AS grp
          FROM event_seats s JOIN seed_events e ON e.id = s.event_id
         WHERE NOT e.sales_soon AND s.state = 'free'
           AND ((s.id * 2654435761) % 100) < e.sold_pct`);
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_orders ON COMMIT DROP AS
        SELECT gen_random_uuid() AS order_id, gen_random_uuid() AS payment_id, x.event_id, x.grp,
               b.id AS user_id, x.n_items, x.subtotal, x.fee, x.subtotal + x.fee AS total,
               least(now() - interval '5 minutes', x.starts_at - interval '2 hours')
                 - make_interval(mins => ((abs(hashtext(x.event_id::text || x.grp)) % (60 * 24 * 85)))) AS paid_at
          FROM (SELECT event_id, grp, max(event_n) AS event_n, max(starts_at) AS starts_at, count(*) AS n_items, sum(price) AS subtotal,
                       sum(greatest(round(price * 0.05), 2000))::int AS fee
                  FROM seed_sold GROUP BY event_id, grp) x
          JOIN seed_buyers b ON b.n = abs(hashtext(x.event_id::text || ':' || x.grp)) % (SELECT count(*) FROM seed_buyers)`);
      await tx.$executeRawUnsafe(`
        INSERT INTO orders (id, user_id, event_id, status, hold_expires_at, subtotal, discount, service_fee, total, paid_amount,
                            refunded_amount, created_at, updated_at, paid_at, closed_at)
        SELECT order_id, user_id, event_id, 'paid', paid_at - interval '1 minute', subtotal, 0, fee, total, total, 0,
               paid_at - interval '3 minutes', paid_at, paid_at, paid_at
          FROM seed_orders`);
      await tx.$executeRawUnsafe(`
        INSERT INTO order_items (order_id, event_seat_id, price, discount, fee)
        SELECT o.order_id, s.seat_id, s.price, 0, greatest(round(s.price * 0.05), 2000)::int
          FROM seed_sold s JOIN seed_orders o ON o.event_id = s.event_id AND o.grp = s.grp`);
      await tx.$executeRawUnsafe(`
        INSERT INTO tickets (order_id, event_id, event_seat_id, owner_id, nonce, paid_price, fee, created_at, updated_at,
                             checked_in_at, checked_in_gate)
        SELECT o.order_id, s.event_id, s.seat_id, o.user_id, substr(md5(s.seat_id::text || 'n'), 1, 10), s.price,
               greatest(round(s.price * 0.05), 2000)::int, o.paid_at, o.paid_at,
               CASE WHEN s.starts_at < now() AND s.seat_id % 10 <> 0 THEN s.starts_at - interval '20 minutes' END,
               CASE WHEN s.starts_at < now() AND s.seat_id % 10 <> 0 THEN 'Gate ' || (1 + s.seat_id % 4) END
          FROM seed_sold s JOIN seed_orders o ON o.event_id = s.event_id AND o.grp = s.grp`);
      await tx.$executeRawUnsafe(`UPDATE event_seats s SET state = 'sold' FROM seed_sold x WHERE x.seat_id = s.id`);
      await tx.$executeRawUnsafe(`
        UPDATE events e SET sold_count = c.n FROM (SELECT event_id, count(*) AS n FROM seed_sold GROUP BY event_id) c WHERE c.event_id = e.id`);
      console.log(`[seed] orders and tickets in ${Math.round((Date.now() - started) / 1000)}s`);

      // ---------------- payments + provider records ----------------
      await tx.$executeRawUnsafe(`
        INSERT INTO payments (id, order_id, provider_payment_id, amount, status, created_at, updated_at, processed_at)
        SELECT payment_id, order_id, 'pay_seed_' || replace(payment_id::text, '-', ''), total, 'succeeded', paid_at - interval '1 minute', paid_at, paid_at
          FROM seed_orders`);
      await tx.$executeRawUnsafe(`
        INSERT INTO paystub_payments (id, merchant_ref, amount, refunded_amount, status, callback_url, return_url, idempotency_key, created_at, updated_at)
        SELECT 'pay_seed_' || replace(payment_id::text, '-', ''), payment_id::text, total, 0, 'succeeded', 'seed', 'seed', payment_id::text,
               paid_at - interval '1 minute', paid_at
          FROM seed_orders`);

      // ---------------- ledger: one balanced transaction per order ----------------
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_ltx ON COMMIT DROP AS
        SELECT nextval(pg_get_serial_sequence('ledger_transactions', 'id')) AS tx_id, o.*, e.organizer_id
          FROM seed_orders o JOIN events e ON e.id = o.event_id`);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_transactions (id, kind, idempotency_key, order_id, event_id, organizer_id, created_at)
        SELECT tx_id, 'payment_captured', 'payment_captured:' || payment_id, order_id, event_id, organizer_id, paid_at FROM seed_ltx`);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_entries (transaction_id, account_id, amount, kind, created_at)
        SELECT l.tx_id, a.id, v.amount, 'payment_captured', l.paid_at
          FROM seed_ltx l
          CROSS JOIN LATERAL (VALUES ('provider_cash', l.total::bigint),
                                     ('org_payable:' || l.organizer_id, -l.subtotal::bigint),
                                     ('service_fees', -l.fee::bigint)) v(code, amount)
          JOIN ledger_accounts a ON a.code = v.code`);

      // payouts for past events marked paid_out: commission 8% (floor) + payout
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE seed_payouts ON COMMIT DROP AS
        SELECT e.id AS event_id, e.organizer_id, e.starts_at + interval '3 days' AS at,
               coalesce(sum(o.subtotal), 0)::bigint AS sales,
               floor(coalesce(sum(o.subtotal), 0) * 8 / 100.0)::bigint AS commission
          FROM events e LEFT JOIN seed_orders o ON o.event_id = e.id
         WHERE e.status = 'paid_out' GROUP BY e.id`);
      await tx.$executeRawUnsafe(`
        INSERT INTO payouts (event_id, organizer_id, sales, refunds, commission, amount, created_at)
        SELECT event_id, organizer_id, sales, 0, commission, sales - commission, at FROM seed_payouts`);
      for (const [kind, sign] of [['commission', 'commission'], ['payout', 'payout']] as const) {
        await tx.$executeRawUnsafe(`
          CREATE TEMP TABLE seed_${kind} ON COMMIT DROP AS
          SELECT nextval(pg_get_serial_sequence('ledger_transactions', 'id')) AS tx_id, p.* FROM seed_payouts p WHERE p.sales > 0`);
        await tx.$executeRawUnsafe(`
          INSERT INTO ledger_transactions (id, kind, idempotency_key, event_id, organizer_id, created_at)
          SELECT tx_id, '${kind}', '${kind}:' || event_id, event_id, organizer_id, at FROM seed_${kind}`);
        const lines =
          sign === 'commission'
            ? `('org_payable:' || l.organizer_id, l.commission), ('commission', -l.commission)`
            : `('org_payable:' || l.organizer_id, l.sales - l.commission), ('provider_cash', -(l.sales - l.commission))`;
        await tx.$executeRawUnsafe(`
          INSERT INTO ledger_entries (transaction_id, account_id, amount, kind, created_at)
          SELECT l.tx_id, a.id, v.amount, '${kind}', l.at
            FROM seed_${kind} l CROSS JOIN LATERAL (VALUES ${lines}) v(code, amount)
            JOIN ledger_accounts a ON a.code = v.code
           WHERE v.amount <> 0`);
      }

      // balances and daily aggregates (triggers were off during the bulk load)
      await tx.$executeRawUnsafe(`
        UPDATE ledger_accounts a SET balance = coalesce(s.sum, 0)
          FROM (SELECT account_id, sum(amount) AS sum FROM ledger_entries GROUP BY account_id) s WHERE s.account_id = a.id`);
      await tx.$executeRawUnsafe(`
        INSERT INTO ledger_daily (day, account_id, kind, amount)
        SELECT (created_at AT TIME ZONE 'UTC')::date, account_id, kind, sum(amount) FROM ledger_entries GROUP BY 1, 2, 3
        ON CONFLICT (day, account_id, kind) DO UPDATE SET amount = EXCLUDED.amount`);

      // controllers: controller k works the events of organizer (k-1) % 5
      await tx.$executeRawUnsafe(`
        INSERT INTO event_controllers (event_id, user_id)
        SELECT e.id, c.id FROM events e
          JOIN seed_orgs o ON o.id = e.organizer_id
          JOIN (SELECT id, (row_number() OVER (ORDER BY email) - 1) % 5 AS org_n FROM users WHERE role = 'controller') c ON c.org_n = o.n`);
      // demo promo codes on every on-sale event
      await tx.$executeRawUnsafe(`
        INSERT INTO promo_codes (event_id, code, kind, value, max_uses)
        SELECT id, 'DEMO10', 'percent'::"PromoKind", 10, 1000 FROM events WHERE status = 'on_sale'
        UNION ALL SELECT id, 'MINUS100', 'fixed'::"PromoKind", 10000, 500 FROM events WHERE status = 'on_sale'`);
      await tx.$executeRawUnsafe(`UPDATE events SET status = 'sold_out' WHERE status = 'on_sale' AND sold_count >= capacity`);
      await tx.$executeRaw`
        INSERT INTO system_state (key, value) VALUES ('seed', ${JSON.stringify({ scale: scaleName, at: new Date().toISOString() })}::jsonb)`;
    },
    { timeout: 60 * 60 * 1000, maxWait: 60_000 },
  );
  await db.$executeRawUnsafe('ANALYZE');
  const stats = (
    await db.$queryRaw<{ users: bigint; events: bigint; tickets: bigint; seats: bigint }[]>`
      SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM events) AS events,
             (SELECT count(*) FROM tickets) AS tickets, (SELECT count(*) FROM event_seats) AS seats`
  )[0]!;
  console.log(
    `[seed] done in ${Math.round((Date.now() - started) / 1000)}s: users=${stats.users} events=${stats.events} places=${stats.seats} tickets=${stats.tickets}`,
  );
  return true;
}

if (require.main === module) {
  const db = new PrismaClient();
  seed(db)
    .then(() => db.$disconnect())
    .catch(async (err) => {
      console.error(err);
      await db.$disconnect();
      process.exit(1);
    });
}
