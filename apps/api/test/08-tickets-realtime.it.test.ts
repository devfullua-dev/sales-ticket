import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WS, type SeatChange } from '@tickets/shared';
import { API_A, API_B, buy, http, makeEvent, makeUser, makeUsers, orderStatus, socket, startStack, until, type Stack, type TestUser } from './harness';

type TicketOut = { id: string; qr: string | null; status: string };

/** Invariants 13, 15 / acceptance 1, 2, 3: tickets, transfer, gate control. */
describe('tickets and gate control', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  async function paidTicket(buyer: TestUser, eventId: string, seatId: number) {
    const { orderId } = await buy(buyer, eventId, [seatId]);
    await until(() => orderStatus(s.db, orderId), (st) => st === 'paid');
    const list = await http<{ items: TicketOut[] }>('GET', '/api/tickets', { token: buyer.token });
    const id = (await s.db.$queryRaw<{ id: bigint }[]>`SELECT id FROM tickets WHERE order_id = ${orderId}::uuid`)[0]!.id;
    const t = await http<TicketOut>('GET', `/api/tickets/${id}`, { token: buyer.token });
    expect(list.status).toBe(200);
    return t.body;
  }

  it('transfer: the new owner gets a new QR, the old QR stops working; forged codes are rejected', async () => {
    const org = await makeUser(s.db, 'organizer');
    const ctl = await makeUser(s.db, 'controller');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    await http('POST', `/api/organizer/events/${eventId}/controllers`, { token: org.token, body: { email: ctl.email } });
    const [a, b] = await makeUsers(s.db, 'buyer', 2);
    const t = await paidTicket(a!, eventId, seatIds[0]!);
    expect(t.qr).toMatch(/^T\d+-/);

    const tr = await http('POST', `/api/tickets/${t.id}/transfer`, { token: a!.token, body: { email: b!.email } });
    expect(tr.status).toBe(200);
    const mine = await http<{ items: TicketOut[] }>('GET', '/api/tickets', { token: b!.token });
    const fresh = mine.body.items.find((x) => x.status === 'valid')!;
    const newQr = (await http<TicketOut>('GET', `/api/tickets/${fresh.id}`, { token: b!.token })).body.qr!;
    expect(newQr).not.toBe(t.qr);

    const scan = (code: string, base = API_A) => http<{ result: string }>('POST', `/api/checkin/${eventId}`, { token: ctl.token, body: { code, gate: 'A' }, base });
    expect((await scan(t.qr!)).body.result).toBe('TRANSFERRED');
    const forged = newQr.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    expect((await scan(forged)).body.result).toBe('INVALID_CODE');
    expect((await scan('T999999-deadbeef-' + 'a'.repeat(16))).body.result).toBe('INVALID_CODE');

    // the same QR shown at two gates at the same moment: exactly one admission
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => scan(newQr, i % 2 ? API_B : API_A)));
    const kinds = results.map((r) => r.body.result);
    expect(kinds.filter((k) => k === 'ADMITTED')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'ALREADY_USED')).toHaveLength(19);
    // a used ticket can be neither refunded nor transferred
    expect((await http('POST', `/api/tickets/${fresh.id}/refund`, { token: b!.token, body: {} })).status).toBe(409);
  });

  it('a refunded ticket is rejected at the gate', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const a = await makeUser(s.db, 'buyer');
    const t = await paidTicket(a, eventId, seatIds[0]!);
    expect((await http('POST', `/api/tickets/${t.id}/refund`, { token: a.token, body: {} })).status).toBe(200);
    const r = await http<{ result: string }>('POST', `/api/checkin/${eventId}`, { token: org.token, body: { code: t.qr!, gate: 'B' } });
    expect(r.body.result).toBe('REFUNDED');
  });
});

/** Invariant 3 (server time) / acceptance 1, 2: live seat map across api copies. */
describe('realtime through two api copies', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it('a hold made through copy A reaches a viewer on copy B in under a second; missed changes are replayed', async () => {
    const org = await makeUser(s.db, 'organizer');
    const { eventId, seatIds } = await makeEvent(s.db, org);
    const buyer = await makeUser(s.db, 'buyer');
    const viewer = await socket(API_B);
    const ack = await viewer.emitWithAck(WS.subscribeEvent, { eventId });
    expect(ack.ok).toBe(true);
    expect(Math.abs(Date.parse(ack.serverNow) - Date.now())).toBeLessThan(5000);

    const got = new Promise<{ change: SeatChange; at: number }>((resolve) => viewer.once(WS.seats, (change: SeatChange) => resolve({ change, at: Date.now() })));
    const started = Date.now();
    const hold = await http('POST', `/api/events/${eventId}/holds`, { token: buyer.token, body: { seatIds: [seatIds[3]] }, base: API_A });
    expect(hold.status).toBe(201);
    const { change, at } = await got;
    expect(at - started).toBeLessThan(1000);
    expect(change.seats).toEqual([expect.objectContaining({ id: seatIds[3], status: 'held' })]);
    viewer.disconnect();

    // a client that was offline asks for everything after the last seq it saw
    const late = await socket(API_A);
    const replayed: SeatChange[] = [];
    late.on(WS.seats, (c: SeatChange) => replayed.push(c));
    const ack2 = await late.emitWithAck(WS.subscribeEvent, { eventId, lastSeq: change.seq - 1 });
    expect(ack2.replayed).toBeGreaterThanOrEqual(1);
    await until(async () => replayed.length, (n) => n >= 1, 3000);
    expect(replayed[0]!.seq).toBe(change.seq);
    late.disconnect();
  });

  it('private rooms: an order update goes only to its owner; event admin room is for its organizer only', async () => {
    const [orgA, orgB] = [await makeUser(s.db, 'organizer'), await makeUser(s.db, 'organizer')];
    const { eventId, seatIds } = await makeEvent(s.db, orgA);
    const [owner, stranger] = await makeUsers(s.db, 'buyer', 2);
    const ownerSock = await socket(API_B, owner!.token);
    const strangerSock = await socket(API_B, stranger!.token);
    const strangerGot: unknown[] = [];
    strangerSock.on(WS.order, (m: unknown) => strangerGot.push(m));
    const ownerGot = new Promise((resolve) => ownerSock.once(WS.order, resolve));
    await buy(owner!, eventId, [seatIds[0]!]);
    await ownerGot;
    await new Promise((r) => setTimeout(r, 300));
    expect(strangerGot).toHaveLength(0);

    const orgBSock = await socket(API_A, orgB.token);
    expect((await orgBSock.emitWithAck(WS.subscribeAdmin, { eventId })).ok).toBe(false);
    const orgASock = await socket(API_A, orgA.token);
    expect((await orgASock.emitWithAck(WS.subscribeAdmin, { eventId })).ok).toBe(true);
    for (const x of [ownerSock, strangerSock, orgBSock, orgASock]) x.disconnect();
  });
});
