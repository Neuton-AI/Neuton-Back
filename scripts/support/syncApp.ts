import { Module } from '@nestjs/common';
import type { HttpOptions } from '../../src/http/application.js';
import { AnalyticsModule } from '../../src/modules/analytics/analytics.module.js';
import { ANALYTICS_DEPS } from '../../src/modules/analytics/analytics.persistence.js';
import { CategoriesModule } from '../../src/modules/categories/categories.module.js';
import { CATEGORIES_DATABASE } from '../../src/modules/categories/categories.persistence.js';
import type {
  ShopContext,
  ShopRole,
} from '../../src/modules/identity/contracts.js';
import {
  IdentityRepository,
  SessionVerifier,
} from '../../src/modules/identity/identity.ports.js';
import { InventoryModule } from '../../src/modules/inventory/inventory.module.js';
import { INVENTORY_DATABASE } from '../../src/modules/inventory/inventory.persistence.js';
import { OrdersModule } from '../../src/modules/orders/orders.module.js';
import { ORDERS_DATABASE } from '../../src/modules/orders/orders.persistence.js';
import { ReceiptsModule } from '../../src/modules/receipts/receipts.module.js';
import { RECEIPTS_DATABASE } from '../../src/modules/receipts/receipts.persistence.js';
import { RecipeModule } from '../../src/modules/recipes/recipe.module.js';
import { RECIPE_DATABASE } from '../../src/modules/recipes/recipe.persistence.js';
import { SyncModule } from '../../src/modules/sync/sync.module.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import { httpClient, testApplication } from './httpClient.js';

@Module({
  imports: [
    InventoryModule,
    RecipeModule,
    CategoriesModule,
    ReceiptsModule,
    OrdersModule,
    SyncModule,
    AnalyticsModule,
  ],
})
class Root {
  readonly marker = true;
}
export async function buildSyncApplication(
  database: object,
  shop: ShopContext,
  userId: string,
  role: ShopRole = 'owner',
  options?: Partial<HttpOptions>,
) {
  const app = await testApplication(
    Root,
    [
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
          verify: (token: string) =>
            Promise.resolve(
              token === 'test-session'
                ? { id: userId, email: 'sync@example.com' }
                : null,
            ),
        },
      ],
      [
        IdentityRepository,
        {
          findProfile: () => Promise.resolve(null),
          findMembership: (_id: string, shopId: string) =>
            Promise.resolve(shopId === shop.id ? { shopId, role } : null),
          findShop: () => Promise.resolve(shop),
        },
      ],
    ],
    options,
  );
  return httpClient(app);
}
