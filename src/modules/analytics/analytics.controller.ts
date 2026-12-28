import {
  Controller,
  Get,
  Header,
  Inject,
  Query,
  UseGuards,
} from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { AnalyticsService } from './analytics.service.js';
import { dashboardSchema, recentSchema } from './contracts.js';
@Controller('api/v1/analytics')
@UseGuards(ShopGuard)
export class AnalyticsController {
  private readonly analytics: AnalyticsService;

  constructor(@Inject(AnalyticsService) analytics: AnalyticsService) {
    this.analytics = analytics;
  }
  @Get('dashboard')
  @Header('Cache-Control', 'no-store')
  dashboard(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.analytics.dashboard(
      actor,
      parseRequest(dashboardSchema, query).period,
    );
  }
  @Get('recent-orders')
  @Header('Cache-Control', 'no-store')
  recent(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.analytics.recent(
      actor,
      parseRequest(recentSchema, query).limit,
    );
  }
  @Get('low-stock')
  @Header('Cache-Control', 'no-store')
  lowStock(@CurrentActor() actor: ActorContext) {
    return this.analytics.lowStock(actor);
  }
  @Get('inventory-value')
  @Header('Cache-Control', 'no-store')
  inventory(@CurrentActor() actor: ActorContext) {
    return this.analytics.inventoryValue(actor);
  }
}
