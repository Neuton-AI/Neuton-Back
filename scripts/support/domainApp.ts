import { AppModule } from '../../src/app.js';
import { DomainAudit } from '../../src/lib/domainAudit.js';
import type { MediaUploadDeps } from '../../src/lib/mediaUploads.js';
import { mediaUploadServices } from '../../src/lib/mediaUploads.js';
import { searchProductForCountry } from '../../src/lib/supermarket/product-search.js';
import { ANALYTICS_DEPS } from '../../src/modules/analytics/analytics.persistence.js';
import { CATEGORIES_DATABASE } from '../../src/modules/categories/categories.persistence.js';
import type {
  ShopContext,
  ShopRole,
} from '../../src/modules/identity/contracts.js';
import {
  IdentityRepository,
  SessionVerifier,
} from '../../src/modules/identity/identity.ports.js';
import { INVENTORY_DATABASE } from '../../src/modules/inventory/inventory.persistence.js';
import { OrdersAudit } from '../../src/modules/orders/orders.audit.js';
import { ORDERS_DATABASE } from '../../src/modules/orders/orders.persistence.js';
import { RECEIPTS_DATABASE } from '../../src/modules/receipts/receipts.persistence.js';
import { RECEIPTS_AUDIT } from '../../src/modules/receipts/receipts.service.js';
import { RECIPE_DATABASE } from '../../src/modules/recipes/recipe.persistence.js';
import { RECIPE_SEARCH } from '../../src/modules/recipes/recipe.service.js';
import { SHOPS_DATABASE } from '../../src/modules/shops/shops.persistence.js';
import { SHOPS_AUDIT } from '../../src/modules/shops/shops.service.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import {
  defaultUploadServices,
  UPLOAD_SERVICES,
} from '../../src/modules/uploads/uploads.persistence.js';
import { httpClient, testApplication } from './httpClient.js';
export const SHOP_ID = '22222222-2222-2222-2222-222222222222',
  USER_ID = '33333333-3333-3333-3333-333333333333';
export const TEST_SHOP: ShopContext = {
  id: SHOP_ID,
  name: 'Test Shop',
  slug: 'test-shop',
  currency: 'USD',
  countryCode: 'ES',
  timezone: 'UTC',
  storeAddress: null,
  targetProfitMargin: '30.00',
  hourlyLaborCost: '25.00',
  deliveryBaseFee: '5.00',
};
export interface DomainDeps {
  db: object;
  deleteObject?: (key: string) => Promise<void>;
  uploads?: Omit<MediaUploadDeps, 'db'>;
  now?: () => Date;
}
export async function domainHarness(
  role: ShopRole = 'owner',
  search: typeof searchProductForCountry = searchProductForCountry,
  countryCode = TEST_SHOP.countryCode,
) {
  let current: DomainDeps | undefined;
  const database = new Proxy<Record<PropertyKey, unknown>>(
    {},
    {
      get(_target, key) {
        if (
          ![
            'select',
            'insert',
            'update',
            'delete',
            'execute',
            'transaction',
          ].includes(String(key))
        )
          return undefined;
        return (...args: unknown[]) => {
          if (!current) throw new Error('Test database was not configured');
          const fn: unknown = Reflect.get(current.db, key);
          if (typeof fn !== 'function') {
            throw new Error(`Test database method ${String(key)} is missing`);
          }
          const result: unknown = Reflect.apply(fn, current.db, args);
          return result;
        };
      },
    },
  );
  const uploads = {
    ...defaultUploadServices,
    db: database,
    ...Object.fromEntries(
      Object.keys(mediaUploadServices).map((key) => [
        key,
        (...args: unknown[]) => {
          const fn: unknown = Reflect.get(
            current?.uploads ?? mediaUploadServices,
            key,
          );
          if (typeof fn !== 'function') {
            throw new Error(`Upload method ${key} is missing`);
          }
          const result: unknown = Reflect.apply(fn, undefined, args);
          return result;
        },
      ]),
    ),
  };
  const app = await testApplication(AppModule, [
    [INVENTORY_DATABASE, database],
    [RECIPE_DATABASE, database],
    [CATEGORIES_DATABASE, database],
    [ORDERS_DATABASE, database],
    [RECEIPTS_DATABASE, database],
    [RECEIPTS_AUDIT, () => Promise.resolve(undefined)],
    [SHOPS_DATABASE, database],
    [SYNC_DATABASE, database],
    [RECIPE_SEARCH, search],
    [UPLOAD_SERVICES, uploads],
    [
      ANALYTICS_DEPS,
      {
        db: database,
        now: () => current?.now?.() ?? new Date('2026-06-15T12:34:56Z'),
      },
    ],
    [DomainAudit, { record: () => Promise.resolve(undefined) }],
    [OrdersAudit, { record: () => Promise.resolve(undefined) }],
    [SHOPS_AUDIT, () => Promise.resolve(undefined)],
    [
      SessionVerifier,
      {
        verify: (token: string) =>
          Promise.resolve(
            token === 'test'
              ? { id: USER_ID, email: 'tester@example.com' }
              : null,
          ),
      },
    ],
    [
      IdentityRepository,
      {
        findProfile: () => Promise.resolve(null),
        findMembership: (_id: string, shopId: string) =>
          Promise.resolve(shopId === SHOP_ID ? { shopId, role } : null),
        findShop: () => Promise.resolve({ ...TEST_SHOP, countryCode }),
      },
    ],
  ]);
  const client = httpClient(app, {
    cookie: '__Host-neuton-session=test',
    'x-shop-id': SHOP_ID,
  });
  return {
    app: client,
    nest: app,
    use: (deps: DomainDeps) => {
      current = deps;
    },
    close: () => app.close(),
  };
}
