import { expect, test } from '@playwright/test';
import { createEvent, expireHoldsOfEvent, focusSeat, seatStatus, uiLogin } from './helpers';

/**
 * Two browsers on one seat map, connected to different api copies (?node=a / ?node=b pin the
 * Socket.IO connection to api1 / api2 through nginx).
 */
test('a seat held in one browser turns unavailable in the other without reload; after expiry both see it free', async ({ browser, request }) => {
  const { eventId } = await createEvent(request);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await uiLogin(a, 'buyer11@tickets.local');
  await uiLogin(b, 'buyer12@tickets.local');
  await a.goto(`/en/events/${eventId}?node=a`);
  await b.goto(`/en/events/${eventId}?node=b`);

  await focusSeat(b, 0);
  await expect(seatStatus(b)).toContainText('— free');

  // keyboard selection in browser A
  await focusSeat(a, 0);
  await a.keyboard.press('Enter');
  await expect(a.getByTestId('hold-timer')).toBeVisible();
  await expect(a.getByTestId('cart-items')).toContainText('row 1');

  // browser B learns about it through the other api copy, no reload
  const started = Date.now();
  await focusSeat(b, 0);
  await expect(seatStatus(b)).toContainText('— on hold', { timeout: 5000 });
  expect(Date.now() - started).toBeLessThan(5000);

  // the hold runs out (time shifted in the database) → free again for both
  expireHoldsOfEvent(eventId);
  await focusSeat(b, 0);
  await expect(seatStatus(b)).toContainText('— free', { timeout: 20_000 });
  await focusSeat(a, 0);
  await expect(seatStatus(a)).toContainText('— free', { timeout: 20_000 });
  await ctxA.close();
  await ctxB.close();
});
