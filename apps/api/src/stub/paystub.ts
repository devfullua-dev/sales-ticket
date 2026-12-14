import { randomBytes } from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, Injectable, Logger, type NestMiddleware, Param, Post, Query, Res, type OnModuleInit } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { loadConfig, PrismaClient, signWebhook, type WebhookPayload } from '@tickets/core';

/**
 * Payment provider stub. Behaves like an external PSP:
 *  - hosted pay page with "Success" / "Decline" / "Close without answer";
 *  - HMAC-signed webhooks (X-Paystub-Signature: t=<unix>,v1=<hex sha256>), retried on delivery errors;
 *  - chaos mode (PAYSTUB_CHAOS=true): duplicates, delays up to 60s, out-of-order (`failed` after
 *    `succeeded`), lost and badly signed webhooks, and every 10th API request answers 503;
 *  - full and partial refunds with their own webhooks; idempotency keys on every mutation;
 *  - ≤ PAYSTUB_RATE_LIMIT_RPS (20) API requests per second, the rest get 429;
 *  - status API (single + list by updated_after) used by reconciliation.
 * Its state lives in its own tables (paystub_*), it never touches ours.
 */

type StubPaymentRow = {
  id: string;
  merchant_ref: string;
  amount: number;
  refunded_amount: number;
  status: 'pending' | 'succeeded' | 'failed';
  callback_url: string;
  return_url: string;
  updated_at: Date;
};
type StubRefundRow = { id: string; payment_id: string; amount: number; status: string; idempotency_key: string; callback_url: string; updated_at: Date; created_at: Date };

const PENDING_PAYMENT_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class StubDb extends PrismaClient {}

/** Counters exposed on /stub/health — lets tests and demos see that the merchant respects the limit. */
export const stubStats = { requests: 0, rateLimited: 0, unavailable: 0 };

/** Sliding-window limiter + chaos 503 for the provider API. */
@Injectable()
export class RateLimitMiddleware implements NestMiddleware {
  private hits: number[] = [];
  private counter = 0;
  use(req: Request, res: Response, next: NextFunction): void {
    const cfg = loadConfig();
    const now = Date.now();
    this.hits = this.hits.filter((t) => t > now - 1000);
    stubStats.requests++;
    if (this.hits.length >= cfg.PAYSTUB_RATE_LIMIT_RPS) {
      stubStats.rateLimited++;
      res.setHeader('retry-after', '1');
      res.status(429).json({ error: 'rate_limited' });
      return;
    }
    this.hits.push(now);
    this.counter++;
    if (cfg.PAYSTUB_CHAOS && this.counter % 10 === 0) {
      stubStats.unavailable++;
      res.status(503).json({ error: 'chaos_unavailable' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${cfg.PAYSTUB_API_KEY}`) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  }
}

@Injectable()
export class WebhookSender {
  private readonly log = new Logger('Webhooks');
  private seq = 0;

  async send(url: string, payload: WebhookPayload, opts: { badSignature?: boolean } = {}): Promise<void> {
    const cfg = loadConfig();
    const body = JSON.stringify(payload);
    for (let attempt = 0; attempt < 6; attempt++) {
      const t = String(Math.floor(Date.now() / 1000));
      const sig = opts.badSignature ? 'f'.repeat(64) : signWebhook(cfg.PAYSTUB_WEBHOOK_SECRET, t, body);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-paystub-signature': `t=${t},v1=${sig}` },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok || (res.status >= 400 && res.status < 500)) return; // 4xx: merchant rejected (e.g. bad signature) — no retry
      } catch {
        /* network error → retry */
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    this.log.warn(`webhook ${payload.id} not delivered`);
  }

  /** Normal mode: deliver once. Chaos: duplicate / delay ≤ 60s / reorder / drop / bad signature. */
  dispatch(url: string, payload: WebhookPayload): void {
    const cfg = loadConfig();
    if (!cfg.PAYSTUB_CHAOS) {
      void this.send(url, payload);
      return;
    }
    const roll = Math.random();
    const later = (ms: number, p: WebhookPayload, o?: { badSignature?: boolean }) => setTimeout(() => void this.send(url, p, o), ms);
    if (roll < 0.15) {
      this.log.log(`chaos: dropping ${payload.type} ${payload.id}`);
      return;
    }
    if (roll < 0.2) {
      later(0, payload, { badSignature: true });
      return;
    }
    if (roll < 0.45) {
      later(0, payload);
      later(Math.random() * 5000, payload); // duplicate
    } else if (roll < 0.7) {
      later(Math.random() * 60_000, payload); // delayed up to a minute
    } else {
      later(0, payload);
    }
    if (payload.type === 'payment.succeeded' && Math.random() < 0.3) {
      // out of order: a stale "failed" arrives after "succeeded"
      const bogus: WebhookPayload = { ...payload, id: `${payload.id}_late_${++this.seq}`, type: 'payment.failed' };
      later(1000 + Math.random() * 10_000, bogus);
    }
  }
}

const id = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;

function paymentOut(p: StubPaymentRow) {
  return {
    id: p.id,
    merchantRef: p.merchant_ref,
    amount: p.amount,
    refundedAmount: p.refunded_amount,
    status: p.status,
    payUrl: `${loadConfig().PAYSTUB_PUBLIC_URL}/pay/${p.id}`,
    updatedAt: p.updated_at.toISOString(),
  };
}
function refundOut(r: StubRefundRow) {
  return { id: r.id, paymentId: r.payment_id, amount: r.amount, status: r.status, idempotencyKey: r.idempotency_key, updatedAt: r.updated_at.toISOString() };
}

@Controller('stub/api')
export class StubApiController implements OnModuleInit {
  constructor(
    private readonly db: StubDb,
    private readonly hooks: WebhookSender,
  ) {}

  /** Refunds left pending by a restart are completed on boot. */
  async onModuleInit(): Promise<void> {
    setInterval(() => void this.completeDueRefunds(), 1000).unref();
  }

  private async completeDueRefunds(): Promise<void> {
    const due = await this.db.$queryRaw<StubRefundRow[]>`
      SELECT * FROM paystub_refunds WHERE status = 'pending' AND created_at < now() - interval '300 milliseconds' LIMIT 200`;
    for (const r of due) await this.completeRefund(r.id);
  }

  private async completeRefund(refundId: string): Promise<void> {
    const cfg = loadConfig();
    const failRate = cfg.PAYSTUB_REFUND_FAIL_RATE ?? 0;
    const refuse = Math.random() < failRate;
    const done = await this.db.$transaction(async (tx) => {
      if (refuse) {
        const r = (await tx.$queryRaw<StubRefundRow[]>`
          UPDATE paystub_refunds SET status = 'failed', updated_at = now() WHERE id = ${refundId} AND status = 'pending' RETURNING *`)[0];
        if (!r) return null;
        const p = (await tx.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE id = ${r.payment_id}`)[0]!;
        return { r, p };
      }
      const r = (await tx.$queryRaw<StubRefundRow[]>`
        UPDATE paystub_refunds SET status = 'succeeded', updated_at = now() WHERE id = ${refundId} AND status = 'pending' RETURNING *`)[0];
      if (!r) return null;
      const p = (await tx.$queryRaw<StubPaymentRow[]>`
        UPDATE paystub_payments SET refunded_amount = refunded_amount + ${r.amount}, updated_at = now() WHERE id = ${r.payment_id} RETURNING *`)[0]!;
      return { r, p };
    });
    if (!done) return;
    this.hooks.dispatch(done.r.callback_url, {
      id: id('evt'),
      type: refuse ? 'refund.failed' : 'refund.succeeded',
      createdAt: new Date().toISOString(),
      data: {
        paymentId: done.p.id,
        merchantRef: done.p.merchant_ref,
        amount: done.r.amount,
        refundId: done.r.id,
        refundIdempotencyKey: done.r.idempotency_key,
        ...(refuse ? { failureReason: 'card account closed' } : {}),
      },
    });
  }

  private async expireIfStale(p: StubPaymentRow): Promise<StubPaymentRow> {
    if (p.status !== 'pending' || Date.now() - p.updated_at.getTime() < PENDING_PAYMENT_TTL_MS) return p;
    const rows = await this.db.$queryRaw<StubPaymentRow[]>`
      UPDATE paystub_payments SET status = 'failed', updated_at = now() WHERE id = ${p.id} AND status = 'pending' RETURNING *`;
    return rows[0] ?? p;
  }

  @Post('payments')
  async createPayment(
    @Body() body: { merchantRef?: string; amount?: number; returnUrl?: string; callbackUrl?: string },
    @Headers('idempotency-key') key: string | undefined,
    @Res() res: Response,
  ) {
    if (!body.merchantRef || !Number.isInteger(body.amount) || (body.amount ?? 0) <= 0 || !body.callbackUrl || !body.returnUrl || !key) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    await this.db.$executeRaw`
      INSERT INTO paystub_payments (id, merchant_ref, amount, status, callback_url, return_url, idempotency_key)
      VALUES (${id('pay')}, ${body.merchantRef}, ${body.amount}, 'pending', ${body.callbackUrl}, ${body.returnUrl}, ${key})
      ON CONFLICT (idempotency_key) DO NOTHING`;
    const p = (await this.db.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE idempotency_key = ${key}`)[0]!;
    if (p.amount !== body.amount || p.merchant_ref !== body.merchantRef) return res.status(422).json({ error: 'idempotency_key_reused' });
    return res.status(201).json(paymentOut(p));
  }

  @Get('payments')
  async listPayments(@Query('updated_after') after: string | undefined, @Query('limit') limit: string | undefined) {
    const since = after ? new Date(after) : new Date(0);
    const rows = await this.db.$queryRaw<StubPaymentRow[]>`
      SELECT * FROM paystub_payments WHERE updated_at > ${since} ORDER BY updated_at LIMIT ${Math.min(Number(limit) || 500, 1000)}`;
    return { items: rows.map(paymentOut) };
  }

  @Get('payments/:id')
  async getPayment(@Param('id') pid: string, @Res() res: Response) {
    const p = (await this.db.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE id = ${pid}`)[0];
    if (!p) return res.status(404).json({ error: 'not_found' });
    return res.json(paymentOut(await this.expireIfStale(p)));
  }

  @Post('refunds')
  async createRefund(
    @Body() body: { paymentId?: string; amount?: number; callbackUrl?: string },
    @Headers('idempotency-key') key: string | undefined,
    @Res() res: Response,
  ) {
    if (!body.paymentId || !Number.isInteger(body.amount) || (body.amount ?? 0) <= 0 || !key) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const result = await this.db.$transaction(async (tx) => {
      const existing = (await tx.$queryRaw<StubRefundRow[]>`SELECT * FROM paystub_refunds WHERE idempotency_key = ${key}`)[0];
      if (existing) return { status: 200, body: refundOut(existing) };
      const p = (await tx.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE id = ${body.paymentId} FOR UPDATE`)[0];
      if (!p) return { status: 404, body: { error: 'payment_not_found' } };
      if (p.status !== 'succeeded') return { status: 422, body: { error: 'payment_not_captured' } };
      const reserved = (await tx.$queryRaw<{ s: bigint | null }[]>`
        SELECT sum(amount) AS s FROM paystub_refunds WHERE payment_id = ${p.id} AND status IN ('pending', 'succeeded')`)[0]!;
      if (Number(reserved.s ?? 0) + (body.amount ?? 0) > p.amount) return { status: 422, body: { error: 'refund_exceeds_payment' } };
      const r = (await tx.$queryRaw<StubRefundRow[]>`
        INSERT INTO paystub_refunds (id, payment_id, amount, status, idempotency_key, callback_url)
        VALUES (${id('re')}, ${p.id}, ${body.amount}, 'pending', ${key}, ${body.callbackUrl ?? p.callback_url}) RETURNING *`)[0]!;
      return { status: 201, body: refundOut(r) };
    });
    return res.status(result.status).json(result.body);
  }

  @Get('refunds')
  async listRefunds(@Query('updated_after') after: string | undefined, @Query('limit') limit: string | undefined) {
    const since = after ? new Date(after) : new Date(0);
    const rows = await this.db.$queryRaw<StubRefundRow[]>`
      SELECT * FROM paystub_refunds WHERE updated_at > ${since} ORDER BY updated_at LIMIT ${Math.min(Number(limit) || 500, 1000)}`;
    return { items: rows.map(refundOut) };
  }

  @Get('refunds/:id')
  async getRefund(@Param('id') rid: string, @Res() res: Response) {
    const r = (await this.db.$queryRaw<StubRefundRow[]>`SELECT * FROM paystub_refunds WHERE id = ${rid}`)[0];
    if (!r) return res.status(404).json({ error: 'not_found' });
    return res.json(refundOut(r));
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Hosted payment page (what the buyer sees instead of a real card form). */
@Controller('stub/pay')
export class StubPayPageController {
  constructor(
    private readonly db: StubDb,
    private readonly hooks: WebhookSender,
  ) {}

  @Get(':id')
  async page(@Param('id') pid: string, @Res() res: Response) {
    const p = (await this.db.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE id = ${pid}`)[0];
    if (!p) return res.status(404).send('Payment not found');
    const amount = (p.amount / 100).toLocaleString('uk-UA', { minimumFractionDigits: 2 });
    const disabled = p.status !== 'pending' ? 'disabled' : '';
    res.type('html').send(`<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>PayStub — ${esc(p.id)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#1e293b;padding:2rem;border-radius:1rem;width:min(420px,90vw);box-shadow:0 10px 40px #0008}
h1{font-size:1.1rem;margin:0 0 .5rem;color:#94a3b8}.amt{font-size:2.2rem;font-weight:700;margin:.5rem 0 1.5rem}
button{width:100%;padding:.9rem;margin:.35rem 0;border:0;border-radius:.6rem;font-size:1rem;font-weight:600;cursor:pointer}
button:focus-visible{outline:3px solid #fbbf24;outline-offset:2px}.ok{background:#22c55e;color:#052e16}.no{background:#ef4444;color:#fff}.close{background:#334155;color:#e2e8f0}
.st{font-size:.85rem;color:#94a3b8}</style></head><body><main class="card">
<h1>PayStub · тестовий платіж</h1><div class="amt" data-testid="amount">${amount} ₴</div>
<p class="st">Статус: <b data-testid="status">${esc(p.status)}</b> · ${esc(p.id)}</p>
<form method="post" action="${esc(pid)}/succeed"><button class="ok" ${disabled} data-testid="pay-success">Успех</button></form>
<form method="post" action="${esc(pid)}/fail"><button class="no" ${disabled} data-testid="pay-fail">Отказ</button></form>
<form method="post" action="${esc(pid)}/close"><button class="close" data-testid="pay-close">Закрыть без ответа</button></form>
</main></body></html>`);
  }

  @Post(':id/:action')
  @HttpCode(303)
  async act(@Param('id') pid: string, @Param('action') action: string, @Res() res: Response) {
    const p = (await this.db.$queryRaw<StubPaymentRow[]>`SELECT * FROM paystub_payments WHERE id = ${pid}`)[0];
    if (!p) return res.status(404).send('Payment not found');
    if (action === 'succeed' || action === 'fail') {
      const status = action === 'succeed' ? 'succeeded' : 'failed';
      const updated = (await this.db.$queryRaw<StubPaymentRow[]>`
        UPDATE paystub_payments SET status = ${status}, updated_at = now() WHERE id = ${pid} AND status = 'pending' RETURNING *`)[0];
      if (updated) {
        this.hooks.dispatch(updated.callback_url, {
          id: id('evt'),
          type: status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
          createdAt: new Date().toISOString(),
          data: { paymentId: updated.id, merchantRef: updated.merchant_ref, amount: updated.amount },
        });
      }
    } else if (action !== 'close') {
      return res.status(400).send('Unknown action');
    }
    // "close without answer": no status change, no webhook — the buyer just goes back
    return res.redirect(303, p.return_url);
  }
}
