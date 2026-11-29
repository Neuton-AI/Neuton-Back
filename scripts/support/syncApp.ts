import { Module } from '@nestjs/common';
import type { Database } from '../../src/db/client.js';
import type {
  ShopContext,
  ShopRole,
} from '../../src/modules/identity/contracts.js';
import { InventoryModule } from '../../src/modules/inventory/inventory.module.js';
import { RecipeModule } from '../../src/modules/recipes/recipe.module.js';
import { CategoriesModule } from '../../src/modules/categories/categories.module.js';
import { ReceiptsModule } from '../../src/modules/receipts/receipts.module.js';
import { OrdersModule } from '../../src/modules/orders/orders.module.js';
import { SyncModule } from '../../src/modules/sync/sync.module.js';
import { AnalyticsModule } from '../../src/modules/analytics/analytics.module.js';
import { ANALYTICS_DEPS } from '../../src/modules/analytics/analytics.persistence.js';
import { INVENTORY_DATABASE } from '../../src/modules/inventory/inventory.persistence.js';
import { RECIPE_DATABASE } from '../../src/modules/recipes/recipe.persistence.js';
import { CATEGORIES_DATABASE } from '../../src/modules/categories/categories.persistence.js';
import { RECEIPTS_DATABASE } from '../../src/modules/receipts/receipts.persistence.js';
import { ORDERS_DATABASE } from '../../src/modules/orders/orders.persistence.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import {
  IdentityRepository,
  SessionVerifier,
} from '../../src/modules/identity/identity.ports.js';
import { httpClient, testApplication } from './httpClient.js';
@Module({ imports: [InventoryModule, RecipeModule, CategoriesModule, ReceiptsModule, OrdersModule, SyncModule, AnalyticsModule] })
class Root {}
export async function buildSyncApplication(
  database: Database,
  shop: ShopContext,
  userId: string,
  role: ShopRole = 'owner',
) {
  const app = await testApplication(Root, [
    [INVENTORY_DATABASE, database],
    [RECIPE_DATABASE, database],
    [CATEGORIES_DATABASE, database],
    [RECEIPTS_DATABASE, database],
    [ORDERS_DATABASE, database],
    [SYNC_DATABASE, database],
    [ANALYTICS_DEPS, { db: database, now: () => new Date() }],
    [
      SessionVerifier,
      {
        verify: async (token: string) =>
          token === 'test-session'
            ? { id: userId, email: 'sync@example.com' }
            : null,
      },
    ],
    [
      IdentityRepository,
      {
        findProfile: async () => null,
        findMembership: async (_id: string, shopId: string) =>
          shopId === shop.id ? { shopId, role } : null,
        findShop: async () => shop,
      },
    ],
  ]);
  return httpClient(app);
}
