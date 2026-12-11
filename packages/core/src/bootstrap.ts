import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { seed } from './seed/seed';

/** One-shot container: apply migrations, then the idempotent seed. */
export function migrate(databaseUrl?: string): void {
  const schema = path.join(__dirname, '..', 'prisma', 'schema.prisma');
  const cli = require.resolve('prisma/build/index.js');
  execFileSync(process.execPath, [cli, 'migrate', 'deploy', '--schema', schema], {
    stdio: 'inherit',
    env: { ...process.env, ...(databaseUrl ? { DATABASE_URL: databaseUrl } : {}) },
  });
}

async function main(): Promise<void> {
  console.log('[bootstrap] applying migrations');
  migrate();
  const db = new PrismaClient();
  try {
    await seed(db);
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
