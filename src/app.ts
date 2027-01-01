import { Controller, Get, Module } from '@nestjs/common';
import { corsOrigins, env } from './env.js';
import { createHttpApplication, type HttpOptions } from './http/application.js';
import { LoggerImpl } from './lib/logger/index.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { CategoriesModule } from './modules/categories/categories.module.js';
import { IdentityModule } from './modules/identity/identity.module.js';
import { sessionOrigins } from './modules/identity/session-http.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { ReceiptsModule } from './modules/receipts/receipts.module.js';
import { RecipeModule } from './modules/recipes/recipe.module.js';
import { ShopsModule } from './modules/shops/shops.module.js';
import { SyncModule } from './modules/sync/sync.module.js';
import { UploadsModule } from './modules/uploads/uploads.module.js';

@Controller()
class HealthController {
  @Get('health') health() {
    return { ok: true, service: 'neuton-api' };
  }
}
@Module({
  imports: [
    IdentityModule,
    InventoryModule,
    RecipeModule,
    CategoriesModule,
    OrdersModule,
    ReceiptsModule,
    UploadsModule,
    ShopsModule,
    AnalyticsModule,
    SyncModule,
    BillingModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
export interface BuildAppOptions {
  logger?: boolean;
  http?: Partial<HttpOptions>;
}
export function buildApp(options: BuildAppOptions = {}) {
  return createHttpApplication(AppModule, {
    origins: [...corsOrigins, ...sessionOrigins],
    bodyLimit: env.JSON_BODY_LIMIT_BYTES,
    rateLimit: { max: env.RATE_LIMIT_MAX, windowMs: env.RATE_LIMIT_WINDOW },
    trustProxy: env.TRUST_PROXY,
    ...(options.logger === false
      ? { logger: new LoggerImpl({ write: () => undefined }, {}, null) }
      : {}),
    ...options.http,
  });
}
