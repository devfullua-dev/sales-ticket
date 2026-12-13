import { expect, test } from '@playwright/test';
import { createEvent, expireHoldsOfEvent, focusSeat, uiLogin } from './helpers';

test('queue with capacity 1: the second buyer waits and gets to seat selection after the first', async ({ browser, request }) => {
  const { eventId } = await createEvent(request, { queueThreshold: 0, queueCapacity: 1 });
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await uiLogin(a, 'buyer21@tickets.local');
  await uiLogin(b, 'buyer22@tickets.local');

  // entering seat selection puts a buyer in the queue; the first one is let in at once
  await a.goto(`/en/events/${eventId}`);
  await expect(a.getByRole('application')).toBeVisible({ timeout: 20_000 });

  await b.goto(`/en/events/${eventId}`);
  await expect(b.getByTestId('queue-position')).toHaveText('1');
  await expect(b.getByRole('application')).toHaveCount(0);

  // the first buyer holds a seat and does not pay; their hold (and purchase window) ends
  await focusSeat(a, 0);
  await a.keyboard.press('Enter');
  await expect(a.getByTestId('cart-items')).toBeVisible();
  expireHoldsOfEvent(eventId);

  // the second buyer is let in without reloading
  await expect(b.getByRole('application')).toBeVisible({ timeout: 30_000 });
  await ctxA.close();
  await ctxB.close();
});
