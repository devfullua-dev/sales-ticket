import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_A, API_B, http, makeEvent, makeUser, makeUsers, startStack, type Stack } from './harness';

/** Invariant 1 / acceptance 4: a seat is sold once; a multi-seat hold is all-or-nothing. */
describe('seat is held and sold only once', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('200 concurrent holds of the same seats through both api copies → exactly one wins', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyers = await makeUsers(s.db, 'buyer', 200);
    const wanted = seatIds.slice(0, 2);
    const results = await Promise.all(
      buyers.map((b, i) => http('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { seatIds: wanted }, base: i % 2 ? API_B : API_A })),
    );
    const ok = results.filter((r) => r.status === 201 || r.status === 200);
    expect(ok).toHaveLength(1);
    const failed = results.filter((r) => r.status === 409);
    expect(failed).toHaveLength(199);
    for (const f of failed) expect(f.body.error?.code).toBe('SEATS_UNAVAILABLE');
    const held = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(DISTINCT hold_order_id) AS n FROM event_seats WHERE id = ANY(${wanted}::bigint[]) AND hold_order_id IS NOT NULL`;
    expect(Number(held[0]!.n)).toBe(1);
  });

  it('a multi-seat hold is all-or-nothing', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const [a, b] = await makeUsers(s.db, 'buyer', 2);
    expect((await http('POST', `/api/events/${eventId}/holds`, { token: a!.token, body: { seatIds: [seatIds[1]] } })).status).toBe(201);
    const r = await http('POST', `/api/events/${eventId}/holds`, { token: b!.token, body: { seatIds: [seatIds[0], seatIds[1], seatIds[2]] } });
    expect(r.status).toBe(409);
    const leaked = await s.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM event_seats WHERE id = ANY(${[seatIds[0], seatIds[2]]}::bigint[]) AND hold_order_id IS NOT NULL`;
    expect(Number(leaked[0]!.n)).toBe(0);
  });

  it('the database itself refuses a second valid ticket for a seat', async () => {
    const t = await s.db.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE indexname = 'tickets_one_valid_per_seat'`;
    expect(t[0]?.indexdef).toMatch(/UNIQUE.*event_seat_id.*WHERE.*valid/i);
  });
});
