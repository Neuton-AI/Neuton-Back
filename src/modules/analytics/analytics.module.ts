import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { AnalyticsController } from './analytics.controller.js';
import {
  ANALYTICS_DEPS,
  AnalyticsPersistence,
  defaultAnalyticsDeps,
} from './analytics.persistence.js';
import { AnalyticsService } from './analytics.service.js';
@Module({
  imports: [IdentityModule],
  controllers: [AnalyticsController],
  providers: [
    AnalyticsService,
    AnalyticsPersistence,
    { provide: ANALYTICS_DEPS, useValue: defaultAnalyticsDeps },
  ],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
