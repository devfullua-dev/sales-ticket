import { Prisma, PrismaClient } from '@prisma/client';

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient;

export function createPrisma(url?: string): PrismaClient {
  return new PrismaClient({
    datasources: url ? { db: { url } } : undefined,
    log: [{ emit: 'event', level: 'warn' }],
  });
}

/** Postgres serialization/deadlock errors are retried transparently. */
function isRetryable(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return true;
    const meta = JSON.stringify(err.meta ?? {});
    return meta.includes('40P01') || meta.includes('40001');
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    return /40P01|40001|deadlock detected|could not serialize/.test(err.message);
  }
  return false;
}

export async function withTx<T>(
  db: PrismaClient,
  fn: (tx: Tx) => Promise<T>,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<T> {
  const retries = opts.retries ?? 4;
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(fn, { timeout: opts.timeoutMs ?? 30_000, maxWait: 30_000 });
    } catch (err) {
      if (attempt < retries && isRetryable(err)) {
        await new Promise((r) => setTimeout(r, 20 * 2 ** attempt + Math.random() * 30));
        continue;
      }
      throw err;
    }
  }
}

/** Transaction-scoped advisory lock keyed by an arbitrary string. */
export async function advisoryXactLock(tx: Tx, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function dbNow(tx: Tx | PrismaClient): Promise<Date> {
  const rows = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
  return rows[0]!.now;
}

export const toNum = (v: bigint | number | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
