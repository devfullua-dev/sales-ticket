import { z } from 'zod';
import { ruleDurationsFromEnv, type RuleDurations } from '@tickets/shared';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(16),
  QR_SECRET: z.string().min(16),
  PUBLIC_URL: z.string().url().default('http://localhost:8080'),
  PAYSTUB_INTERNAL_URL: z.string().url().default('http://localhost:4000'),
  PAYSTUB_PUBLIC_URL: z.string().url().default('http://localhost:8080/stub'),
  PAYSTUB_WEBHOOK_URL: z.string().url().default('http://localhost:3000/api/payments/webhook'),
  PAYSTUB_WEBHOOK_SECRET: z.string().min(8),
  PAYSTUB_API_KEY: z.string().min(4),
  PAYSTUB_CHAOS: z.enum(['true', 'false', '1', '0']).default('false').transform((v) => v === 'true' || v === '1'),
  PAYSTUB_RATE_LIMIT_RPS: z.coerce.number().int().min(1).default(20),
  /** Share of refunds the stub refuses with refund.failed (0..1, default 0). */
  PAYSTUB_REFUND_FAIL_RATE: z.coerce.number().min(0).max(1).optional(),
  PROVIDER_RPS: z.coerce.number().int().min(1).default(15),
  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: z.coerce.number().int().default(1025),
  MAIL_FROM: z.string().default('Tickets <no-reply@tickets.local>'),
  MAILPIT_API_URL: z.string().url().optional(),
  INSTANCE_ID: z.string().default('local'),
  /** Postgres advisory-lock based sweeper interval */
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(200).default(5000),
});

export type AppConfig = z.infer<typeof EnvSchema> & { durations: RuleDurations };

let cached: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached && env === process.env) return cached;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${fields}`);
  }
  const config = { ...parsed.data, durations: ruleDurationsFromEnv(env) };
  if (env === process.env) cached = config;
  return config;
}

/** Tests change env between suites. */
export function resetConfigCache(): void {
  cached = null;
}
