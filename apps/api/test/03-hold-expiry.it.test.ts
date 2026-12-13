import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buy, http, makeEvent, makeUser, orderStatus, sleep, startStack, stubAction, until, type Stack } from './harness';

/** Invariant 3 / acceptance 7: holds end by the DB clock; a late payment follows the late-payment rule. */
describe('holds expire by server time, late payments are handled automatically', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('seats are free for everyone after the hold time even with no worker running', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const [a, b] = [await makeUser(s.db, 'buyer'), await makeUser(s.db, 'buyer')];
    const first = await http<{ holdExpiresAt: string; serverNow: string }>('POST', `/api/events/${eventId}/holds`, { token: a.token, body: { seatIds: [seatIds[0]] } });
    expect(first.status).toBe(201);
    // the timer is defined by the server clock: expiry - serverNow = hold TTL, whatever the client's clock says
    expect(Date.parse(first.body.holdExpiresAt) - Date.parse(first.body.serverNow)).toBeGreaterThanOrEqual(5900);
    expect((await http('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { seatIds: [seatIds[0]] } })).status).toBe(409);
    await sleep(6500);
    const map = await http<{ seats: { ids: number[]; status: number[] } }>('GET', `/api/events/${eventId}/seats`);
    expect(map.body.seats.status[map.body.seats.ids.indexOf(seatIds[0]!)]).toBe(0);
    expect((await http('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { seatIds: [seatIds[0]] } })).status).toBe(201);
  });

  it('payment arriving after the hold, seats still free → tickets are issued', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const a = await makeUser(s.db, 'buyer');
    const { orderId, providerId } = await buy(a, eventId, [seatIds[0]!, seatIds[1]!], { pay: false });
    await sleep(6500);
    await stubAction(providerId, 'succeed');
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    const tickets = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE order_id = ${orderId}::uuid AND status = 'valid'`;
    expect(Number(tickets[0]!.n)).toBe(2);
  });

  it('payment arriving after the hold, seats taken by someone else → full refund, no tickets', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const [a, b] = [await makeUser(s.db, 'buyer'), await makeUser(s.db, 'buyer')];
    const { orderId, paymentId, providerId } = await buy(a, eventId, [seatIds[0]!], { pay: false });
    await sleep(6500);
    expect((await http('POST', `/api/events/${eventId}/holds`, { token: b.token, body: { seatIds: [seatIds[0]] } })).status).toBe(201);
    await stubAction(providerId, 'succeed');
    const refund = await until(
      () => s.db.$queryRaw<{ amount: number; reason: string }[]>`SELECT amount, reason::text FROM refunds WHERE payment_id = ${paymentId}::uuid`,
      (r) => r.length > 0,
    );
    const paid = await s.db.$queryRaw<{ amount: number }[]>`SELECT amount FROM payments WHERE id = ${paymentId}::uuid`;
    expect(refund).toHaveLength(1);
    expect(refund[0]!.amount).toBe(paid[0]!.amount);
    expect(refund[0]!.reason).toBe('unfulfilled');
    const tickets = await s.db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE order_id = ${orderId}::uuid`;
    expect(Number(tickets[0]!.n)).toBe(0);
  });
});
