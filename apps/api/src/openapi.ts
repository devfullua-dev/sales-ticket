import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { buildDocument } from './main';

/**
 * Writes the OpenAPI document without touching Postgres or Redis (connections are lazy).
 * Usage: node dist/openapi.js <out.json>. CI regenerates it and fails on any diff.
 */
async function run(): Promise<void> {
  process.env.DATABASE_URL ??= 'postgresql://openapi:openapi@localhost:1/openapi';
  process.env.JWT_SECRET ??= 'openapi-generation-only-secret';
  process.env.QR_SECRET ??= 'openapi-generation-only-secret';
  process.env.PAYSTUB_WEBHOOK_SECRET ??= 'openapi-only';
  process.env.PAYSTUB_API_KEY ??= 'openapi-only';
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['docs'] });
  const doc = buildDocument(app);
  const out = process.argv[2] ?? 'openapi.json';
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  await app.close();
  console.log(`OpenAPI written to ${out} (${Object.keys(doc.paths).length} paths)`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
