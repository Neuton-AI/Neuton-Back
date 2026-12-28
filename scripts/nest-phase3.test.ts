import { z } from 'zod';
import type { ShopRole } from '../src/modules/identity/contracts.js';
import { testDatabase } from './support/testDatabase.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Module } from '@nestjs/common';
import request from 'supertest';
import { createHttpApplication } from '../src/http/application.js';
import { AnalyticsController } from '../src/modules/analytics/analytics.controller.js';
import {
  ANALYTICS_DEPS,
  AnalyticsPersistence,
} from '../src/modules/analytics/analytics.persistence.js';
import { AnalyticsService } from '../src/modules/analytics/analytics.service.js';
import { AuthService } from '../src/modules/identity/auth.service.js';
import { IdentityModule } from '../src/modules/identity/identity.module.js';
import { SessionService } from '../src/modules/identity/session.service.js';
import { ShopsController } from '../src/modules/shops/shops.controller.js';
import {
  SHOPS_DATABASE,
  ShopsPersistence,
} from '../src/modules/shops/shops.persistence.js';
import {
  SHOPS_AUDIT,
  ShopsService,
} from '../src/modules/shops/shops.service.js';
import { SyncEvents } from '../src/modules/sync/sync-events.js';
import { SHOP_ID, TEST_SHOP, USER_ID } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';

const date = new Date('2026-01-01');
const shop = {
  ...TEST_SHOP,
  lastOrderNumber: 0,
  createdAt: date,
  updatedAt: date,
  privateColumn: 'hidden',
};
async function fixture(
  db: FakeDb,
  role: ShopRole = 'owner',
  shopContext = TEST_SHOP,
) {
  const passwords = new FakeDb({
    'select:users': [[{ hasPassword: true, googleLinked: false }]],
  });
  const passwordDatabase = testDatabase(passwords);
  @Module({
    imports: [
      IdentityModule.register({
        sessionVerifier: {
          verify: (token) =>
            Promise.resolve(
              token === 'test'
                ? { id: USER_ID, email: 'test@example.test' }
                : null,
            ),
        },
        repository: {
          findProfile: () => Promise.resolve(null),
          findMembership: (_id, shopId) =>
            Promise.resolve(shopId === SHOP_ID ? { shopId, role } : null),
          findShop: () => Promise.resolve(shopContext),
        },
      }),
    ],
    controllers: [ShopsController, AnalyticsController],
    providers: [
      { provide: SHOPS_AUDIT, useValue: () => Promise.resolve(undefined) },
      // ShopsService notifies live sync when a shop is removed.
      { provide: SyncEvents, useValue: new SyncEvents() },
      ShopsService,
      ShopsPersistence,
      AnalyticsService,
      AnalyticsPersistence,
      { provide: SHOPS_DATABASE, useValue: db },
      { provide: ANALYTICS_DEPS, useValue: { db, now: () => date } },
      {
        provide: AuthService,
        useValue: new AuthService(
          passwordDatabase,
          new SessionService(passwordDatabase),
          {
            reserve: () => Promise.reject(new Error('Unexpected sign-in')),
          },
        ),
      },
    ],
  })
  class Root {
    readonly marker = true;
  }
  const app = await createHttpApplication(Root, {
    origins: [],
    bodyLimit: 100000,
    rateLimit: { max: 1000, windowMs: 60000 },
  });
  return { app, passwordCalls: passwords.calls };
}
const headers = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };
test('session/profile require authentication but no selected shop; profile fields are explicit', async () => {
  const db = new FakeDb({
    'select:shopMembers': [
      [
        {
          role: 'owner',
          shop,
        },
      ],
    ],
    'select:users': [
      [
        {
          id: USER_ID,
          fullName: 'User',
          avatarUrl: null,
          createdAt: date,
          updatedAt: date,
          passwordHash: 'hidden',
        },
      ],
    ],
  });
  const h = await fixture(db);
  try {
    assert.equal(
      (await request(h.app.getHttpServer()).get('/api/v1/session')).status,
      401,
    );
    const session = await request(h.app.getHttpServer())
      .get('/api/v1/session')
      .set('Cookie', '__Host-neuton-session=test');
    assert.equal(session.status, 200);
    assert.equal(
      readTestResponseField(session.body, 'memberships', 0, 'shop', 'id'),
      SHOP_ID,
    );
    assert.equal(readTestResponseField(session.body, 'hasPassword'), true);
    assert.equal(readTestResponseField(session.body, 'googleLinked'), false);
    const profile = await request(h.app.getHttpServer())
      .get('/api/v1/profile')
      .set('Cookie', '__Host-neuton-session=test');
    assert.equal(profile.status, 200);
    assert.equal(
      readTestResponseField(profile.body, 'profile', 'createdAt'),
      date.toISOString(),
    );
    assert.equal(
      'passwordHash' in
        z
          .record(z.string(), z.unknown())
          .parse(readTestResponseField(profile.body, 'profile')),
      false,
    );
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .get('/api/v1/shop')
          .set('Cookie', '__Host-neuton-session=test')
      ).status,
      400,
    );
  } finally {
    await h.app.close();
  }
});
test('onboarding creates shop and owner in one transaction; the delivery preview is retired', async () => {
  const db = new FakeDb({ 'select:shops': [[]], 'insert:shops': [[shop]] });
  const h = await fixture(db);
  try {
    const response = await request(h.app.getHttpServer())
      .post('/api/v1/shops')
      .set('Cookie', '__Host-neuton-session=test')
      .send({ name: 'Shop', countryCode: 'es' });
    assert.equal(response.status, 201);
    assert.equal(
      readTestResponseField(response.body, 'shop', 'targetProfitMargin'),
      '30.00',
    );
    assert.equal(
      readTestResponseField(response.body, 'shop', 'countryCode'),
      'ES',
    );
    assert.equal(
      'privateColumn' in
        z
          .record(z.string(), z.unknown())
          .parse(readTestResponseField(response.body, 'shop')),
      false,
    );
    assert.equal(db.onlyCallTo('insert', 'shopMembers').inTransaction, true);
    assert.equal(
      readTestResponseField(
        db.onlyCallTo('insert', 'shops').values,
        'countryCode',
      ),
      'ES',
    );
  } finally {
    await h.app.close();
  }
});

test('shop settings persist an explicit zero default fee', async () => {
  const db = new FakeDb({
    'update:shops': [[{ ...shop, deliveryBaseFee: '0.00' }]],
  });
  const h = await fixture(db);
  try {
    const response = await request(h.app.getHttpServer())
      .patch('/api/v1/shop')
      .set(headers)
      .send({ deliveryBaseFee: 0 });
    assert.equal(response.status, 200, response.text);
    assert.equal(
      readTestResponseField(response.body, 'shop', 'deliveryBaseFee'),
      '0.00',
    );
    assert.equal(db.onlyCallTo('update', 'shops').set?.deliveryBaseFee, '0.00');
  } finally {
    await h.app.close();
  }
});
test('tenant/role and password identity checks reject writes before persistence', async () => {
  const db = new FakeDb();
  const h = await fixture(db, 'member');
  try {
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .patch('/api/v1/shop')
          .set(headers)
          .send({ name: 'New' })
      ).status,
      403,
    );
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .get('/api/v1/analytics/dashboard')
          .set({
            ...headers,
            'x-shop-id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          })
      ).status,
      403,
    );
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .post('/api/v1/profile/password')
          .set('Cookie', '__Host-neuton-session=test')
          .send({
            currentPassword: 'private',
            newPassword: 'a new long password',
          })
      ).status,
      401,
    );
    assert.equal(h.passwordCalls.length, 0);
    assert.equal(db.calls.length, 0);
  } finally {
    await h.app.close();
  }
});

test('camelCase catalog queries reject aliases and parse false as false', async () => {
  const { inventoryQuerySchema } = await import(
    '../src/modules/inventory/contracts.js'
  );
  const { recipeQuerySchema } = await import(
    '../src/modules/recipes/contracts.js'
  );
  assert.equal(
    inventoryQuerySchema.parse({ includeInactive: 'false' }).includeInactive,
    false,
  );
  assert.equal(
    recipeQuerySchema.parse({ includeUnverified: 'true' }).includeUnverified,
    true,
  );
  assert.throws(() => inventoryQuerySchema.parse({ include_inactive: 'true' }));
  assert.throws(() => recipeQuerySchema.parse({ include_unverified: 'true' }));
  assert.throws(() => inventoryQuerySchema.parse({ lowStockOnly: 'no' }));
});
