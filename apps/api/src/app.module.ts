import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ApiTags } from '@nestjs/swagger';
import { loadConfig } from '@tickets/core';
import { AuthGuard, Public } from './http/auth';
import { AllErrorsFilter } from './http/errors';
import { IdempotencyInterceptor } from './http/idempotency';
import { HealthOut } from './http/schemas';
import { ApiZodResponse } from './http/zod';
import { DomainService } from './infra/domain.service';
import { EffectsService, ProviderService, RedisService } from './infra/effects.service';
import { PrismaService } from './infra/prisma.service';
import { AuthController } from './modules/auth.controller';
import { CheckinController } from './modules/checkin.controller';
import { EventsController } from './modules/events.controller';
import { FinanceController } from './modules/finance.controller';
import { OrdersController } from './modules/orders.controller';
import { OrganizerController } from './modules/organizer.controller';
import { TicketsController } from './modules/tickets.controller';
import { RealtimeGateway } from './realtime/gateway';

@ApiTags('health')
@Controller('health')
class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  @ApiZodResponse('HealthOut', HealthOut)
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    return { ok: true, instance: loadConfig().INSTANCE_ID };
  }
}

@Module({
  controllers: [
    HealthController,
    AuthController,
    EventsController,
    OrdersController,
    TicketsController,
    OrganizerController,
    CheckinController,
    FinanceController,
  ],
  providers: [
    PrismaService,
    RedisService,
    ProviderService,
    EffectsService,
    DomainService,
    RealtimeGateway,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: AllErrorsFilter },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}
