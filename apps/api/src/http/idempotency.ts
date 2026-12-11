import { createHash } from 'node:crypto';
import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiHeader } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { from, lastValueFrom, type Observable } from 'rxjs';
import { AppError, Prisma } from '@tickets/core';
import { PrismaService } from '../infra/prisma.service';

const IDEMPOTENT = 'http:idempotent';

/** Hold, payment, refund and transfer accept an `Idempotency-Key` header. */
export const Idempotent = () =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Same key + same body → same result; same key + other body → 422' }),
  );

type StoredRow = { request_hash: string; status: string; response_code: number | null; response_body: unknown; stale: boolean };

/**
 * Per-user idempotency keys stored in Postgres:
 *  - first request claims the key (INSERT … ON CONFLICT DO NOTHING) and its outcome is stored,
 *    including business errors (4xx), so a retry gets exactly the same answer;
 *  - same key with a different method/path/body → IDEMPOTENCY_KEY_REUSED (422);
 *  - concurrent duplicate while the first is running → IDEMPOTENCY_IN_PROGRESS (409);
 *  - unexpected failures (5xx) release the key so the client can retry.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http' || !this.reflector.get<boolean>(IDEMPOTENT, ctx.getHandler())) return next.handle();
    const req = ctx.switchToHttp().getRequest<Request & { user?: { id: string } }>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key) return next.handle();
    return from(this.run(req, res, key, next));
  }

  private async run(req: Request & { user?: { id: string } }, res: Response, key: string, next: CallHandler): Promise<unknown> {
    if (key.length > 200) throw new AppError('VALIDATION_ERROR', 400, 'Idempotency-Key is too long');
    const scope = req.user?.id ?? 'anonymous';
    const hash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl.split('?')[0]} ${JSON.stringify(req.body ?? {})}`)
      .digest('hex');
    const db = this.prisma;

    const claimed = await db.$executeRaw`
      INSERT INTO idempotency_keys (scope, key, request_hash, status) VALUES (${scope}, ${key}, ${hash}, 'processing')
      ON CONFLICT (scope, key) DO NOTHING`;
    if (claimed === 0) {
      const row = (
        await db.$queryRaw<StoredRow[]>`
          SELECT request_hash, status, response_code, response_body, updated_at < now() - interval '60 seconds' AS stale
            FROM idempotency_keys WHERE scope = ${scope} AND key = ${key}`
      )[0];
      if (!row) throw new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Retry shortly');
      if (row.request_hash !== hash) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 422, 'This Idempotency-Key was used with a different request');
      }
      if (row.status === 'completed') {
        res.status(row.response_code ?? 200);
        res.setHeader('Idempotent-Replayed', 'true');
        if ((row.response_code ?? 200) >= 400) {
          const body = row.response_body as { error: { code: string; message: string; details?: Record<string, unknown> } };
          throw new AppError(body.error.code as never, row.response_code ?? 409, body.error.message, body.error.details);
        }
        return row.response_body;
      }
      // a crashed request leaves "processing": take it over after a minute
      const taken = row.stale
        ? await db.$executeRaw`
            UPDATE idempotency_keys SET updated_at = now() WHERE scope = ${scope} AND key = ${key} AND status = 'processing'
               AND updated_at < now() - interval '60 seconds'`
        : 0;
      if (taken === 0) throw new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'The same request is still being processed');
    }

    try {
      const result = await lastValueFrom(next.handle(), { defaultValue: null });
      await db.$executeRaw`
        UPDATE idempotency_keys SET status = 'completed', response_code = ${res.statusCode || 200},
               response_body = ${JSON.stringify(result ?? null)}::jsonb, updated_at = now()
         WHERE scope = ${scope} AND key = ${key}`;
      return result;
    } catch (err) {
      if (err instanceof AppError && err.status < 500) {
        const body = { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
        await db.$executeRaw`
          UPDATE idempotency_keys SET status = 'completed', response_code = ${err.status},
                 response_body = ${JSON.stringify(body)}::jsonb, updated_at = now()
           WHERE scope = ${scope} AND key = ${key}`;
      } else {
        await db.$executeRaw`DELETE FROM idempotency_keys WHERE scope = ${scope} AND key = ${key}`.catch(() => undefined);
      }
      throw err;
    }
  }
}

export type { Prisma };
