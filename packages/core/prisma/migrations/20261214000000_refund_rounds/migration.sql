-- A refund the provider refused (refund.failed) can be sent again by finance. Each new attempt
-- goes to the provider under its own idempotency key (<refund id>_r<round>), so the provider
-- does not just replay the stored failure; retries inside one round keep the same key.
ALTER TABLE "refunds" ADD COLUMN "provider_round" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "refunds" ADD COLUMN "failed_at" TIMESTAMPTZ(3);
ALTER TABLE "refunds" ADD CONSTRAINT refunds_round_nonneg CHECK (provider_round >= 0);
