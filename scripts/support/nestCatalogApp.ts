import { SyncModule } from '../../src/modules/sync/sync.module.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { AuditInput } from '../../src/lib/audit.js';
import { DomainAudit } from '../../src/lib/domainAudit.js';
import { CategoriesModule } from '../../src/modules/categories/categories.module.js';
import { CATEGORIES_DATABASE } from '../../src/modules/categories/categories.persistence.js';
import type { ShopRole } from '../../src/modules/identity/contracts.js';
import {
  IdentityRepository,
  SessionVerifier,
} from '../../src/modules/identity/identity.ports.js';
import { InventoryModule } from '../../src/modules/inventory/inventory.module.js';
import { INVENTORY_DATABASE } from '../../src/modules/inventory/inventory.persistence.js';
import { RecipeModule } from '../../src/modules/recipes/recipe.module.js';
import { RECIPE_DATABASE } from '../../src/modules/recipes/recipe.persistence.js';
import {
  RECIPE_PHOTO_CLOCK,
  RECIPE_PHOTO_DATABASE,
  RECIPE_PHOTO_STORAGE,
  type RecipePhotoStorageDeps,
} from '../../src/modules/recipes/recipe-photos.persistence.js';
import { SHOP_ID, TEST_SHOP, USER_ID } from './catalogApp.js';
import { testApplication } from './httpClient.js';

export { SHOP_ID };

export async function buildNestCatalogApp(
  database: object,
  role: ShopRole = 'owner',
  options: {
    photoStorage?: RecipePhotoStorageDeps;
    photoClock?: () => Date;
  } = {},
) {
  const audits: AuditInput[] = [];
  @Module({
    imports: [InventoryModule, RecipeModule, CategoriesModule, SyncModule],
  })
  class TestFeatureModules {
    readonly marker = true;
  }
  const overrides: Array<[unknown, unknown]> = [
    [
      SessionVerifier,
      { verify: () => Promise.resolve({ id: USER_ID, email: null }) },
    ],
    [
      IdentityRepository,
      {
        findMembership: (_userId: string, shopId: string) =>
          Promise.resolve(shopId === SHOP_ID ? { shopId, role } : null),
        findShop: () => Promise.resolve(TEST_SHOP),
        findProfile: () => Promise.resolve(null),
      },
    ],
    [INVENTORY_DATABASE, database],
    [RECIPE_DATABASE, database],
    [RECIPE_PHOTO_DATABASE, database],
    [CATEGORIES_DATABASE, database],
    [SYNC_DATABASE, database],
    [
      DomainAudit,
      {
        record: (_actor: unknown, input: AuditInput) => {
          audits.push(input);
          return Promise.resolve();
        },
      },
    ],
  ];
  if (options.photoStorage) {
    overrides.push([RECIPE_PHOTO_STORAGE, options.photoStorage]);
  }
  if (options.photoClock) {
    overrides.push([RECIPE_PHOTO_CLOCK, options.photoClock]);
  }
  const app = await testApplication(TestFeatureModules, overrides, {
    origins: [],
    bodyLimit: 100000,
    rateLimit: { max: 1000, windowMs: 60000 },
  });
  return { app, audits, close: () => app.close() };
}
