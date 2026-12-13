import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const PASSWORD = 'Passw0rd!';
const ROOT = path.resolve(__dirname, '..', '..', '..');

type Json = Record<string, unknown>;

export async function apiLogin(request: APIRequestContext, email: string): Promise<string> {
  const r = await request.post('/api/auth/login', { data: { email, password: PASSWORD } });
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { token: string }).token;
}

async function apiCall<T = Json>(request: APIRequestContext, token: string, method: 'post' | 'put' | 'get', url: string, data?: unknown): Promise<T> {
  const r = await request[method](url, { headers: { authorization: `Bearer ${token}` }, data });
  expect(r.status(), `${method} ${url}: ${await r.text()}`).toBeLessThan(300);
  return (await r.json()) as T;
}

/** A fresh small event of organizer1, on sale now, with a promo code and controller1 at the gate. */
export async function createEvent(
  request: APIRequestContext,
  opts: { queueThreshold?: number; queueCapacity?: number; title?: string } = {},
): Promise<{ eventId: string; title: string }> {
  const token = await apiLogin(request, 'organizer1@tickets.local');
  const stamp = Date.now().toString(36);
  const venue = await apiCall<{ id: string }>(request, token, 'post', '/api/organizer/venues', {
    name: `E2E Hall ${stamp}`,
    city: 'Kyiv',
    width: 400,
    height: 200,
    zones: [
      {
        key: 'hall',
        name: 'Hall',
        kind: 'seated',
        color: '#6366f1',
        rows: [1, 2, 3].map((r) => ({ label: String(r), x: 40, y: 40 + r * 30, count: 10, step: 30, skip: [] })),
      },
    ],
  });
  const title = opts.title ?? `E2E ${stamp}`;
  const now = Date.now();
  const ev = await apiCall<{ id: string }>(request, token, 'post', '/api/organizer/events', {
    venueId: venue.id,
    title,
    description: 'Created by Playwright',
    category: 'rock',
    startsAt: new Date(now + 20 * 86_400_000).toISOString(),
    salesStartAt: new Date(now - 60_000).toISOString(),
    perUserLimit: 6,
    zonePrices: [{ zoneKey: 'hall', price: 100_000 }],
    queueThreshold: opts.queueThreshold ?? 100_000,
    queueCapacity: opts.queueCapacity ?? 200,
  });
  await apiCall(request, token, 'post', `/api/organizer/events/${ev.id}/publish`);
  await apiCall(request, token, 'post', `/api/organizer/events/${ev.id}/promo-codes`, { code: `E2E${stamp}`.toUpperCase().slice(0, 40), kind: 'percent', value: 10, maxUses: 100 });
  await apiCall(request, token, 'post', `/api/organizer/events/${ev.id}/controllers`, { email: 'controller1@tickets.local' });
  return { eventId: ev.id, title };
}

export const promoFor = (title: string) => `E2E${title.replace('E2E ', '')}`.toUpperCase();

export async function uiLogin(page: Page, email: string, next = '/en'): Promise<void> {
  await page.goto(`/en/login?next=${encodeURIComponent(next.replace(/^\/en/, ''))}`);
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByTestId('whoami')).toBeVisible();
}

/** Keyboard: focus the seat map, move to seat #n (0 = first seat), return the live description. */
export async function focusSeat(page: Page, n: number): Promise<void> {
  const canvas = page.getByRole('application');
  await canvas.focus();
  await page.keyboard.press('ArrowRight');
  for (let i = 0; i < n; i++) await page.keyboard.press('ArrowRight');
}
export const seatStatus = (page: Page) => page.locator('[aria-live="polite"].sr-only');

/**
 * Moves time forward for one order: the hold ends now. The stack runs real durations (10 min),
 * so the test shifts the stored deadline instead of waiting; everything after that — expiry,
 * freeing seats, live updates — is the system's own behaviour.
 */
export function expireHoldsOfEvent(eventId: string): void {
  const sql = `UPDATE orders SET hold_expires_at = now() WHERE event_id = '${eventId}' AND status = 'holding';
               UPDATE event_seats SET hold_expires_at = now() WHERE event_id = '${eventId}' AND hold_order_id IS NOT NULL;`;
  execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'tickets', '-d', 'tickets', '-v', 'ON_ERROR_STOP=1', '-c', sql], { cwd: ROOT, stdio: 'pipe' });
}
