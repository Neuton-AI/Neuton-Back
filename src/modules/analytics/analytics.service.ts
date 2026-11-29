import { Inject, Injectable } from '@nestjs/common';
import type { ActorContext } from '../identity/contracts.js';
import { requireShopPermission } from '../identity/authorization.js';
import { AnalyticsPersistence, type Period } from './analytics.persistence.js';
import { projectOrderResponse } from '../orders/order-response.js';
import type { LowStockResponse } from './contracts.js';
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(AnalyticsPersistence)
    private readonly persistence: AnalyticsPersistence,
  ) {}
  dashboard(actor: ActorContext, period: Period) {
    requireShopPermission(actor, 'dashboard.view_financials');
    return this.persistence.dashboard(actor.shop.id, period);
  }
  async recent(actor: ActorContext, limit: number) {
    requireShopPermission(actor, 'orders.view');
    return projectOrderResponse(actor, await this.persistence.recent(actor.shop.id, limit));
  }
  async lowStock(actor: ActorContext): Promise<LowStockResponse> {
    requireShopPermission(actor, 'inventory.view');
    return { lowStock: await this.persistence.lowStock(actor.shop.id) };
  }
  inventoryValue(actor: ActorContext) {
    requireShopPermission(actor, 'dashboard.view_financials');
    return this.persistence.inventoryValue(actor.shop.id);
  }
}
