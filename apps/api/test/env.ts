/**
 * Test environment: real Postgres and Redis from docker-compose.test.yml (pnpm infra:up).
 * Durations are shortened so expiry / offers / payouts can be observed in seconds.
 */
const PG = process.env.TEST_PG_URL ?? 'postgresql://tickets:tickets@localhost:55433';
Object.assign(process.env, {
  DATABASE_URL: `${PG}/tickets_it?connection_limit=40`,
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:56380/1',
  JWT_SECRET: 'integration-test-jwt-secret',
  QR_SECRET: 'integration-test-qr-secret',
  PUBLIC_URL: 'http://localhost:3201',
  PAYSTUB_INTERNAL_URL: 'http://localhost:4201',
  PAYSTUB_PUBLIC_URL: 'http://localhost:4201/stub',
  PAYSTUB_WEBHOOK_URL: 'http://localhost:3201/api/payments/webhook',
  PAYSTUB_WEBHOOK_SECRET: 'integration-webhook-secret',
  PAYSTUB_API_KEY: 'integration-api-key',
  PAYSTUB_CHAOS: 'false',
  PAYSTUB_RATE_LIMIT_RPS: '20',
  PROVIDER_RPS: '15',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1',
  HOLD_TTL_SECONDS: '6',
  QUEUE_ADMIT_TTL_SECONDS: '60',
  WAITLIST_OFFER_TTL_SECONDS: '4',
  PAYOUT_DELAY_SECONDS: '1',
  TRANSFER_CUTOFF_SECONDS: '3600',
  INSTANCE_ID: 'it',
});
