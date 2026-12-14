import { expect, test } from '@playwright/test';
import { createEvent, focusSeat, promoFor, uiLogin } from './helpers';

test('seats → promo → stub payment → ticket → transfer → gate admits the new QR and rejects the old one', async ({ browser, request }) => {
  const { eventId, title } = await createEvent(request);
  const buyer = await (await browser.newContext()).newPage();
  await uiLogin(buyer, 'buyer31@tickets.local');
  await buyer.goto(`/en/events/${eventId}`);

  // two seats, by keyboard
  await focusSeat(buyer, 0);
  await buyer.keyboard.press('Enter');
  await expect(buyer.getByTestId('cart-items')).toContainText('seat 1');
  await buyer.keyboard.press('ArrowRight');
  await buyer.keyboard.press('Enter');
  await expect(buyer.getByTestId('cart-items')).toContainText('seat 2');
  await expect(buyer.getByTestId('order-total')).toContainText('₴');

  await buyer.getByPlaceholder('Promo code').fill(promoFor(title));
  await buyer.getByRole('button', { name: 'Apply' }).click();
  await expect(buyer.getByText('Discount')).toBeVisible();

  await buyer.getByTestId('checkout').click();
  await expect(buyer).toHaveURL(/\/stub\/pay\//);
  await buyer.getByTestId('pay-success').click();
  await expect(buyer).toHaveURL(new RegExp(`/en/orders/`));
  await expect(buyer.getByTestId('order-status')).toContainText(/paid/i, { timeout: 30_000 });

  await buyer.goto('/en/account');
  const ticket = buyer.getByTestId('ticket').filter({ hasText: title }).first();
  await expect(ticket).toBeVisible();
  const oldQr = (await ticket.getByTestId('ticket-code').textContent())!.trim();

  await ticket.getByRole('button', { name: 'Transfer' }).click();
  const form = ticket.locator('form');
  await form.getByLabel(/e-mail/i).fill('buyer32@tickets.local');
  await form.getByRole('button', { name: 'Transfer' }).click();
  await expect(buyer.getByTestId('ticket').filter({ hasText: oldQr })).toHaveCount(0, { timeout: 15_000 });

  const recipient = await (await browser.newContext()).newPage();
  await uiLogin(recipient, 'buyer32@tickets.local');
  await recipient.goto('/en/account');
  const received = recipient.getByTestId('ticket').filter({ hasText: title }).first();
  const newQr = (await received.getByTestId('ticket-code').textContent())!.trim();
  expect(newQr).not.toBe(oldQr);

  const gate = await (await browser.newContext()).newPage();
  await uiLogin(gate, 'controller1@tickets.local');
  // the gate page takes the event from the URL: works however many events the controller is assigned to
  await gate.goto(`/en/checkin?event=${eventId}`);
  await expect(gate.getByLabel('Event')).toHaveValue(eventId);
  await expect(gate.getByTestId('checkin-counter')).toContainText('Entered: 0 · still expected: 2');
  const scan = async (code: string) => {
    await gate.getByLabel('Ticket code').fill(code);
    await gate.getByRole('button', { name: 'Check' }).click();
  };
  await scan(newQr);
  await expect(gate.getByTestId('checkin-result')).toContainText('Welcome in');
  await scan(oldQr);
  await expect(gate.getByTestId('checkin-result')).toContainText('Ticket transferred');
  await scan(newQr);
  await expect(gate.getByTestId('checkin-result')).toContainText('Already used');
});
