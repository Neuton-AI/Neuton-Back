import { SyncModule } from '../../src/modules/sync/sync.module.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { AuditInput } from '../../src/lib/audit.js';
import { apiLogger } from '../../src/lib/logger/index.js';
import type { Logger } from '../../src/lib/logger/types.js';
import type {
  ActorContext,
  ShopRole,
} from '../../src/modules/identity/contracts.js';
import { IdentityModule } from '../../src/modules/identity/identity.module.js';
import { OrdersAudit } from '../../src/modules/orders/orders.audit.js';
import { OrdersController } from '../../src/modules/orders/orders.controller.js';
import {
  ORDERS_DATABASE,
  OrdersPersistence,
} from '../../src/modules/orders/orders.persistence.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { testApplication } from './httpClient.js';
export const SHOP_ID = '22222222-2222-4222-8222-222222222222';
export const USER_ID = '33333333-3333-4333-8333-333333333333';
export const TEST_SHOP = {
  id: SHOP_ID,
  name: 'Shop',
  slug: 'shop',
  currency: 'USD',
  timezone: 'UTC',
  countryCode: 'ES',
  storeAddress: null,
  targetProfitMargin: '30.00',
  hourlyLaborCost: '25.00',
  deliveryBaseFee: '5.00',
};
export function actorFor(role: ShopRole = 'owner'): ActorContext {
  return {
    shop: TEST_SHOP,
    user: {
      id: USER_ID,
      email: null,
      fullName: null,
      avatarUrl: null,
    },
    role,
    requestId: 'request',
    traceId: 'trace',
    log: apiLogger,
  };
}
export async function buildNestOrdersApp(
  role: ShopRole = 'owner',
  database: object = {},
  logger?: Logger,
) {
  let current = database;
  const audits: AuditInput[] = [];
  const databaseProxy = new Proxy<Record<PropertyKey, unknown>>(
    {},
    {
      get(_target, key) {
        const value: unknown = Reflect.get(current, key);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result: unknown = Reflect.apply(value, current, args);
            return result;
          };
        }
        return value;
      },
    },
  );
  @Module({
    imports: [
      SyncModule,
      IdentityModule.register({
        sessionVerifier: {
          verify: () => Promise.resolve({ id: USER_ID, email: null }),
        },
        repository: {
          findMembership: (_userId: string, shopId: string) =>
            Promise.resolve(shopId === SHOP_ID ? { shopId, role } : null),
          findShop: () => Promise.resolve(TEST_SHOP),
          findProfile: () => Promise.resolve(null),
        },
      }),
    ],
    controllers: [OrdersController],
    providers: [
      { provide: ORDERS_DATABASE, useValue: databaseProxy },
      OrdersPersistence,
      OrdersService,
      {
        provide: OrdersAudit,
        useValue: {
          record: (_actor: ActorContext, input: AuditInput) => {
            audits.push(input);
            return Promise.resolve();
          },
        },
      },
    ],
  })
  class TestOrdersModule {
    readonly marker = true;
  }
  const app = await testApplication(
    TestOrdersModule,
    [[SYNC_DATABASE, databaseProxy]],
    {
      origins: [],
      bodyLimit: 100000,
      rateLimit: { max: 1000, windowMs: 60000 },
      logger,
    },
  );
  return {
    app,
    audits,
    use(next: { db: object }) {
      current = next.db;
    },
    close: () => app.close(),
  };
}
