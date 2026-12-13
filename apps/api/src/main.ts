import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { createAdapter } from '@socket.io/redis-adapter';
import type { NextFunction, Request, Response } from 'express';
import type { ServerOptions } from 'socket.io';
import { loadConfig } from '@tickets/core';
import { AppModule } from './app.module';
import { addZodSchemas } from './http/zod';
import { RedisService } from './infra/effects.service';

/** Socket.IO servers of all api copies exchange broadcasts through Redis pub/sub. */
class RedisIoAdapter extends IoAdapter {
  constructor(
    app: INestApplication,
    private readonly redis: RedisService,
  ) {
    super(app);
  }
  override createIOServer(port: number, options?: ServerOptions): unknown {
    const server = super.createIOServer(port, { ...options, transports: ['websocket'], cors: { origin: true } }) as {
      adapter: (a: unknown) => void;
    };
    server.adapter(createAdapter(this.redis.duplicate(), this.redis.duplicate()));
    return server;
  }
}

export function buildDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Ticket Sales API')
    .setDescription('Concert ticketing: search, seat holds, payments, refunds, transfers, check-in, finance. All money in kopecks (UAH).')
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();
  const doc = SwaggerModule.createDocument(app, config);
  doc.openapi = '3.1.0';
  // route params are validated by ZodPipe (not class-validator), so declare them for clients here
  for (const [path, item] of Object.entries(doc.paths)) {
    const names = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
    for (const op of Object.values(item) as { parameters?: { name: string; in: string }[] }[]) {
      if (typeof op !== 'object' || !op || !('responses' in op)) continue;
      const params = (op.parameters ??= []);
      for (const name of names) {
        if (params.some((p) => p.in === 'path' && p.name === name)) continue;
        params.unshift({
          name,
          in: 'path',
          required: true,
          schema: name === 'id' && /tickets/.test(path) ? { type: 'string', pattern: '^\\d+$' } : name === 'seatId' ? { type: 'integer' } : { type: 'string' },
        } as never);
      }
    }
  }
  return addZodSchemas(doc);
}

/** `docs: false` skips Swagger (tests compile with SWC, whose decorator metadata Swagger cannot read). */
export async function createApp(opts: { docs?: boolean; logger?: boolean } = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger: opts.logger === false ? ['error'] : ['error', 'warn', 'log'] });
  app.setGlobalPrefix('api', { exclude: ['docs'] });
  app.enableShutdownHooks();
  app.use((req: Request & { id?: string }, res: Response, next: NextFunction) => {
    req.id = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
    res.setHeader('x-request-id', req.id);
    next();
  });
  app.useBodyParser('json', { limit: '5mb' });
  app.useWebSocketAdapter(new RedisIoAdapter(app, app.get(RedisService)));
  if (opts.docs !== false) SwaggerModule.setup('docs', app, buildDocument(app), { jsonDocumentUrl: 'docs/openapi.json' });
  return app;
}

async function main(): Promise<void> {
  loadConfig();
  const app = await createApp();
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  new Logger('Main').log(`api ${loadConfig().INSTANCE_ID} listening on ${await app.getUrl()}`);
}

if (typeof require !== 'undefined' && require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
