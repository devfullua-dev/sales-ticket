import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { ProviderError } from './errors';

/**
 * Client for the payment provider (our paystub). All calls go through a Redis sliding-window
 * limiter shared by every api/worker process, so together we stay under the provider's 20 rps.
 * 429/503/network errors surface as ProviderError → callers retry with backoff; every mutating call
 * carries an idempotency key, so a retry can never create a second payment or refund.
 */

const LIMITER_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', key, 0, now - 1000)
local n = redis.call('ZCARD', key)
if n < limit then
  redis.call('ZADD', key, now, now .. '-' .. ARGV[2])
  redis.call('PEXPIRE', key, 2000)
  return 0
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
return (tonumber(oldest[2]) + 1000) - now
`;

export class ProviderLimiter {
  private seq = 0;
  constructor(
    private readonly redis: Redis | null,
    private readonly rps: number,
  ) {}

  async acquire(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      let wait = 0;
      try {
        if (!this.redis) return;
        const res = await this.redis.eval(LIMITER_LUA, 1, 'paystub:rl', String(this.rps), `${process.pid}-${this.seq++}-${Math.random()}`);
        wait = Number(res);
      } catch {
        return; // Redis unavailable: provider-side 429s still protect us, calls are retried safely
      }
      if (wait <= 0) return;
      await new Promise((r) => setTimeout(r, Math.min(wait + 5, 1000)));
    }
  }
}

export type ProviderPayment = { id: string; status: 'pending' | 'succeeded' | 'failed'; amount: number; refundedAmount: number; payUrl: string };
export type ProviderRefund = { id: string; paymentId: string; status: 'pending' | 'succeeded' | 'failed'; amount: number };

export class ProviderClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly limiter: ProviderLimiter,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    await this.limiter.acquire();
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new ProviderError(`provider unreachable: ${(err as Error).message}`, null);
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new ProviderError(`provider responded ${res.status}`, res.status, Number.isFinite(retryAfter) ? retryAfter * 1000 : null);
    }
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new ProviderError(`provider rejected request: ${res.status} ${json.error ?? ''}`, res.status);
    return json;
  }

  createPayment(input: { merchantRef: string; amount: number; returnUrl: string; callbackUrl: string }, idempotencyKey: string) {
    return this.call<ProviderPayment>('POST', '/stub/api/payments', input, idempotencyKey);
  }
  getPayment(id: string) {
    return this.call<ProviderPayment>('GET', `/stub/api/payments/${encodeURIComponent(id)}`);
  }
  createRefund(input: { paymentId: string; amount: number; callbackUrl: string }, idempotencyKey: string) {
    return this.call<ProviderRefund>('POST', '/stub/api/refunds', input, idempotencyKey);
  }
  getRefund(id: string) {
    return this.call<ProviderRefund>('GET', `/stub/api/refunds/${encodeURIComponent(id)}`);
  }
  listPayments(updatedAfter: string, limit = 500) {
    return this.call<{ items: ProviderPayment[] }>('GET', `/stub/api/payments?updated_after=${encodeURIComponent(updatedAfter)}&limit=${limit}`);
  }
  listRefunds(updatedAfter: string, limit = 500) {
    return this.call<{ items: ProviderRefund[] }>('GET', `/stub/api/refunds?updated_after=${encodeURIComponent(updatedAfter)}&limit=${limit}`);
  }
}

/** Retries transient provider failures with exponential backoff + jitter. */
export async function withProviderRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ProviderError) || (err.status !== null && err.status < 500 && err.status !== 429) || i >= attempts - 1) {
        throw err;
      }
      const backoff = err.retryAfterMs ?? 100 * 2 ** i;
      await new Promise((r) => setTimeout(r, backoff + Math.random() * 100));
    }
  }
}

/**
 * Idempotency key of a refund at the provider. Round 0 is the refund id itself; after the provider
 * refused a refund and finance sends it again, round n uses `<id>_r<n>` (uuids contain no `_`).
 */
export function refundProviderKey(refundId: string, round: number): string {
  return round === 0 ? refundId : `${refundId}_r${round}`;
}
export function parseRefundProviderKey(key: string): { refundId: string; round: number } {
  const m = /^([0-9a-f-]{36})(?:_r(\d+))?$/i.exec(key);
  return m ? { refundId: m[1]!, round: m[2] ? Number(m[2]) : 0 } : { refundId: key, round: 0 };
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Verifies `X-Paystub-Signature: t=<unix>,v1=<hex>` over the raw body. */
export function verifyWebhookSignature(secret: string, header: string | undefined, rawBody: string, toleranceSec = 600): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, t, rawBody), 'hex');
  const actual = Buffer.from(v1, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export type WebhookPayload = {
  id: string;
  type: 'payment.succeeded' | 'payment.failed' | 'refund.succeeded' | 'refund.failed';
  createdAt: string;
  data: { paymentId: string; merchantRef: string; amount: number; refundId?: string; refundIdempotencyKey?: string; failureReason?: string };
};
