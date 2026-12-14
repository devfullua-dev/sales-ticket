import { migrate, PrismaClient } from '@tickets/core';

/** Fresh database for every run: drop and recreate `tickets_it`, then apply the real migrations. */
export default async function setup(): Promise<void> {
  const base = process.env.TEST_PG_URL ?? 'postgresql://tickets:tickets@localhost:15433';
  const admin = new PrismaClient({ datasourceUrl: `${base}/tickets_test` });
  try {
    await admin.$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'tickets_it' AND pid <> pg_backend_pid()`);
    await admin.$executeRawUnsafe('DROP DATABASE IF EXISTS tickets_it');
    await admin.$executeRawUnsafe('CREATE DATABASE tickets_it');
  } finally {
    await admin.$disconnect();
  }
  migrate(`${base}/tickets_it`);
}
