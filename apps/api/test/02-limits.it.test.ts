import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_A, API_B, http, makeEvent, makeUser, makeUsers, sleep, smallLayout, startStack, type Stack } from './harness';

/** Invariant 2 / acceptance 5, 6: per-person limit, dance-floor capacity and promo limit under concurrency. */
describe('limits hold under parallel requests', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('10 parallel orders of 2 tickets by one buyer with limit 6 → 3 pass, 6 seats in total', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { perUserLimit: 6 });
    const buyer = await makeUser(s.db, 'buyer');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        http('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body: { seatIds: seatIds.slice(i * 2, i * 2 + 2) }, base: i % 2 ? API_B : API_A }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    for (const r of results.filter((x) => x.status !== 201)) expect(['PER_USER_LIMIT', 'ORDER_SEAT_LIMIT']).toContain(r.body.error?.code);
    const held = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM event_seats s JOIN orders o ON o.id = s.hold_order_id WHERE o.user_id = ${buyer.id}::uuid`;
    expect(Number(held[0]!.n)).toBe(6);
  });

  it('dance floor never oversells: 30 parallel requests for a floor of 10', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId } = await makeEvent(s.db, org, { layout: smallLayout({ rows: 1, perRow: 5, ga: 10 }) });
    const buyers = await makeUsers(s.db, 'buyer', 30);
    const results = await Promise.all(
      buyers.map((b, i) => http('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { ga: { zoneKey: 'floor', quantity: 1 } }, base: i % 2 ? API_B : API_A })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    for (const r of results.filter((x) => x.status !== 201)) expect(r.body.error?.code).toMatch(/GA_CAPACITY_EXCEEDED|SEATS_UNAVAILABLE/);
  });

  it('150 parallel promo applications with limit 100 → exactly 100; expired unpaid orders give the use back', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org, { layout: smallLayout({ rows: 16, perRow: 10 }) });
    const promo = await http('POST', `/api/organizer/events/${eventId}/promo-codes`, { token: org.token, body: { code: 'HUNDRED', kind: 'percent', value: 10, maxUses: 100 } });
    expect(promo.status).toBe(201);
    const buyers = await makeUsers(s.db, 'buyer', 151);
    const orders = await Promise.all(
      buyers.slice(0, 150).map(async (b, i) => {
        const r = await http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { seatIds: [seatIds[i]] } });
        expect(r.status).toBe(201);
        return { b, orderId: r.body.orderId };
      }),
    );
    const applied = await Promise.all(
      orders.map(({ b, orderId }, i) => http('POST', `/api/orders/${orderId}/promo`, { token: b.token, body: { code: 'hundred' }, base: i % 2 ? API_B : API_A })),
    );
    expect(applied.filter((r) => r.status === 200)).toHaveLength(100);
    for (const r of applied.filter((x) => x.status !== 200)) expect(r.body.error?.code).toBe('PROMO_EXHAUSTED');
    const used = await s.db.$queryRaw<{ used_count: number }[]>`SELECT used_count FROM promo_codes WHERE event_id = ${eventId}::uuid`;
    expect(used[0]!.used_count).toBe(100);

    // nobody paid: after the hold time (6 s in tests) the uses come back, without any worker running
    await sleep(7000);
    const late = buyers[150]!;
    const hold = await http<{ orderId: string }>('POST', `/api/events/${eventId}/holds`, { token: late.token, body: { seatIds: [seatIds[150]] } });
    expect(hold.status).toBe(201);
    const again = await http('POST', `/api/orders/${hold.body.orderId}/promo`, { token: late.token, body: { code: 'HUNDRED' } });
    expect(again.status).toBe(200);
  });
});
