import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@tickets/core';

/** Prisma connects lazily on the first query, so building the app (e.g. for OpenAPI generation) needs no DB. */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
