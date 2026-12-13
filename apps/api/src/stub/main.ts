import 'reflect-metadata';
import { Controller, Get, Logger, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@tickets/core';
import { RateLimitMiddleware, StubApiController, StubDb, StubPayPageController, stubStats, WebhookSender } from './paystub';

@Controller('stub')
class StubHealth {
  @Get('health')
  health() {
    return { ok: true, chaos: loadConfig().PAYSTUB_CHAOS, ...stubStats };
  }
}

@Module({ controllers: [StubHealth, StubApiController, StubPayPageController], providers: [StubDb, WebhookSender] })
export class StubModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RateLimitMiddleware).forRoutes(StubApiController);
  }
}

export async function createStubApp(opts: { logger?: boolean } = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(StubModule, { logger: opts.logger === false ? ['error'] : ['error', 'warn', 'log'] });
  app.useBodyParser('urlencoded', { extended: false });
  return app;
}

if (typeof require !== 'undefined' && require.main === module) {
  createStubApp()
    .then(async (app) => {
      await app.listen(Number(process.env.PAYSTUB_PORT ?? 4000), '0.0.0.0');
      new Logger('PayStub').log(`payment stub on :${process.env.PAYSTUB_PORT ?? 4000} (chaos=${loadConfig().PAYSTUB_CHAOS})`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
