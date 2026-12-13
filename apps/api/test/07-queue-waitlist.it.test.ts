import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admitTick, createPrisma, loadConfig, withTx } from '@tickets/core';
import { WorkerService } from '../../worker/src/worker.service';
import { API_A, API_B, buy, http, makeEvent, makeUser, makeUsers, orderStatus, smallLayout, startStack, until, type Stack } from './harness';

/** Invariant 11, 14 / acceptance 16, 17: fair virtual queue and the waitlist. */
describe('virtual queue', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('1000 buyers join through both api copies → exactly 200 admitted, strictly in join order; rejoin keeps the place', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId } = await makeEvent(s.db, org, { queueThreshold: 50, queueCapacity: 200 });
    const buyers = await makeUsers(s.db, 'buyer', 1000);
    const joins = [];
    for (let i = 0; i < buyers.length; i += 100) {
      joins.push(
        ...(await Promise.all(buyers.slice(i, i + 100).map((b, j) => http('POST', `/api/events/${eventId}/queue`, { token: b.token, base: j % 2 ? API_B : API_A })))),
      );
    }
    for (const j of joins) expect(j.status).toBe(200);
    const entries = await s.db.$queryRaw<{ user_id: string; status: string }[]>`SELECT user_id, status::text FROM queue_entries WHERE event_id = ${eventId}::uuid ORDER BY id`;
    expect(entries).toHaveLength(1000);
    expect(entries.slice(0, 200).every((e) => e.status === 'admitted')).toBe(true);
    expect(entries.slice(200).every((e) => e.status === 'waiting')).toBe(true);

    // a reload / second tab: same entry, same position
    const someone = buyers.find((b) => b.id === entries[500]!.user_id)!;
    const p1 = await http<{ position: number }>('GET', `/api/events/${eventId}/queue`, { token: someone.token });
    const p2 = await http<{ position: number }>('POST', `/api/events/${eventId}/queue`, { token: someone.token, base: API_B });
    expect(p1.body.position).toBe(301);
    expect(p2.body.position).toBe(301);

    // 50 slots run out; ten admission ticks race from two separate database clients
    await s.db.$executeRaw`
      UPDATE queue_entries SET slot_expires_at = now() - interval '1 second'
       WHERE id IN (SELECT id FROM queue_entries WHERE event_id = ${eventId}::uuid AND status = 'admitted' ORDER BY id LIMIT 50)`;
    const other = createPrisma();
    const d = loadConfig().durations;
    await Promise.all(Array.from({ length: 10 }, (_, i) => withTx(i % 2 ? other : s.db, (tx) => admitTick(tx, eventId, d))));
    await other.$disconnect();
    const now = await s.db.$queryRaw<{ user_id: string; status: string }[]>`SELECT user_id, status::text FROM queue_entries WHERE event_id = ${eventId}::uuid ORDER BY id`;
    expect(now.filter((e) => e.status === 'admitted')).toHaveLength(200);
    expect(now.slice(50, 250).every((e) => e.status === 'admitted')).toBe(true);
  });

  it('when the queue is engaged, holding seats without an admission is refused', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { queueThreshold: 1, queueCapacity: 1 });
    const [a, b, c] = await makeUsers(s.db, 'buyer', 3);
    for (const u of [a!, b!, c!]) await http('POST', `/api/events/${eventId}/queue`, { token: u.token });
    const r = await http('POST', `/api/events/${eventId}/holds`, { token: c!.token, body: { seatIds: [seatIds[0]] } });
    expect(r.status).toBe(403);
    expect(r.body.error?.code).toBe('QUEUE_NOT_ADMITTED');
  });
});

describe('waitlist', () => {
  let s: Stack;
  let w: WorkerService;
  beforeAll(async () => {
    s = await startStack();
    w = new WorkerService();
    await w.start();
  });
  afterAll(async () => {
    await w.onApplicationShutdown();
    await s.close();
  });

  it('a returned ticket is offered to the first in line; an unused offer moves to the next one', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { layout: smallLayout({ rows: 1, perRow: 1 }) });
    const [a, b, c] = await makeUsers(s.db, 'buyer', 3);
    const { orderId } = await buy(a!, eventId, [seatIds[0]!]);
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    expect((await http('POST', `/api/events/${eventId}/waitlist`, { token: b!.token })).status).toBeLessThan(300);
    expect((await http('POST', `/api/events/${eventId}/waitlist`, { token: c!.token })).status).toBeLessThan(300);

    const ticket = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`)[0]!;
    expect((await http('POST', `/api/tickets/${ticket.id}/refund`, { token: a!.token, body: {} })).status).toBe(200);

    const offerOf = (userId: string) =>
      s.db.$queryRaw<{ status: string }[]>`SELECT status::text FROM waitlist_entries WHERE event_id = ${eventId}::uuid AND user_id = ${userId}::uuid`;
    await until(() => offerOf(b!.id), (r) => r[0]?.status === 'offered');
    // the seat is kept for B: C cannot take it meanwhile
    expect((await http('POST', `/api/events/${eventId}/holds`, { token: c!.token, body: { seatIds: [seatIds[0]] } })).status).toBe(409);
    // B does nothing; after the offer time (4 s in tests) C gets it
    await until(() => offerOf(c!.id), (r) => r[0]?.status === 'offered', 30_000, 250);
    expect((await offerOf(b!.id))[0]!.status).toBe('expired');
    const cOrder = await http<{ id: string } | null>('GET', `/api/events/${eventId}/my-order`, { token: c!.token });
    expect(cOrder.status).toBe(200);
  });
});
