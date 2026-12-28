import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { AppModule } from '../src/app.js';
import { sql as appConnection } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import { SessionVerifier } from '../src/modules/identity/identity.ports.js';
import { httpClient, testApplication } from './support/httpClient.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

test('one session keeps shop roles separate and observes a committed downgrade on reads and replays', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30_000,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const accounts = ['owner', 'staff'].map((name) => {
    const id = randomUUID();
    return { id, email: `${id}@example.test`, fullName: name };
  });
  const [owner, staff] = accounts;
  assert.ok(owner && staff);
  const shopId = randomUUID();
  const otherShopId = randomUUID();
  const membershipId = randomUUID();
  const orderId = randomUUID();
  const otherOrderId = randomUUID();
  const recipeId = randomUUID();
  const app = httpClient(
    await testApplication(AppModule, [
      [
        SessionVerifier,
        {
          verify: (token: string) =>
            Promise.resolve(
              accounts.find((account) => account.id === token) ?? null,
            ),
        },
      ],
    ]),
  );
  const headers = (account: typeof owner, selectedShop = shopId) => ({
    cookie: `__Host-neuton-session=${account.id}`,
    'x-shop-id': selectedShop,
  });
  const get = (resource: string, account = staff, selectedShop = shopId) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/${resource}`,
      headers: headers(account, selectedShop),
    });
  const orderPath = `/api/v1/orders/${orderId}`;
  const snapshot = (account = staff) =>
    app.inject({
      method: 'GET',
      url: orderPath,
      headers: { ...headers(account), 'x-sync-snapshot': 'true' },
    });
  const financialFields =
    /"(?:netProfit|profit|profitSnapshot|profitCorrection|appliedProfitMargin|profitMargin|profitMarginPercent|totalCost|unitCost)"\s*:/;

  try {
    await database.insert(schema.users).values(accounts);
    await database.insert(schema.shops).values([
      {
        countryCode: 'ES',
        id: shopId,
        slug: shopId,
        name: 'Permission shop',
        deliveryBaseFee: '5.75',
      },
      {
        countryCode: 'ES',
        id: otherShopId,
        slug: otherShopId,
        name: 'Other shop',
      },
    ]);
    await database.insert(schema.shopMembers).values([
      { shopId, userId: owner.id, role: 'owner' },
      { id: membershipId, shopId, userId: staff.id, role: 'admin' },
      { shopId: otherShopId, userId: staff.id, role: 'owner' },
    ]);
    await database
      .insert(schema.recipes)
      .values({ id: recipeId, shopId, name: 'Tart' });
    await database.insert(schema.orders).values([
      {
        id: orderId,
        shopId,
        status: 'processing',
        orderNumber: 1,
        totalAmount: '96.00',
        totalCost: '32.00',
        appliedProfitMargin: '30.00',
        deliveryFee: '4.00',
        profitSnapshot: '57.50',
      },
      {
        id: otherOrderId,
        shopId: otherShopId,
        status: 'processing',
        orderNumber: 1,
        totalAmount: '21.00',
        profitSnapshot: '21.00',
      },
    ]);
    await database.insert(schema.orderItems).values({
      shopId,
      orderId,
      recipeId,
      recipeName: 'Tart',
      quantity: '2',
      unitPrice: '46.00',
      unitCost: '16.00',
      costComplete: true,
    });

    const session = async () => {
      const response = await get('session');
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      return new Map<
        string,
        { role: string; permissions: string[]; shop: object }
      >(
        z
          .array(
            z.object({
              role: z.string(),
              permissions: z.array(z.string()),
              shop: z.looseObject({ id: z.string() }),
            }),
          )
          .parse(readTestResponseField(response.json(), 'memberships'))
          .map((entry) => [entry.shop.id, entry]),
      );
    };
    const [saved] = await connection<
      { profit_snapshot: string }[]
    >`SELECT profit_snapshot FROM orders WHERE id = ${orderId}`;
    const profit = Number(saved?.profit_snapshot);
    const ownerResponse = await snapshot(owner);
    assert.equal(ownerResponse.statusCode, 200, ownerResponse.body);
    assert.equal(
      readTestResponseField(ownerResponse.json(), 'order', 'netProfit'),
      profit,
    );
    assert.equal(
      readTestResponseField(
        ownerResponse.json(),
        'order',
        'items',
        0,
        'unitCost',
      ),
      '16.00',
    );
    const ownerDashboard = await get('analytics/dashboard', owner);
    assert.equal(ownerDashboard.statusCode, 200, ownerDashboard.body);
    assert.equal(
      readTestResponseField(ownerDashboard.json(), 'summary', 'netProfit'),
      profit,
    );
    for (const route of ['orders', 'analytics/recent-orders']) {
      const response = await get(route, owner);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(
        z
          .array(z.object({ id: z.string(), netProfit: z.unknown() }))
          .parse(readTestResponseField(response.json(), 'orders'))
          .find((row) => row.id === orderId)?.netProfit,
        profit,
      );
    }
    const settings = await app.inject({
      method: 'PATCH',
      url: '/api/v1/shop',
      headers: headers(owner),
      payload: { deliveryBaseFee: 0 },
    });
    assert.equal(settings.statusCode, 200, settings.body);
    assert.equal(
      readTestResponseField(settings.json(), 'shop', 'deliveryBaseFee'),
      '0.00',
    );
    assert.equal(
      readTestResponseField(
        (await get('shop', owner)).json(),
        'shop',
        'deliveryBaseFee',
      ),
      '0.00',
    );

    const ownerDetail = await get(`orders/${orderId}`, owner);
    assert.equal(ownerDetail.statusCode, 200, ownerDetail.body);
    assert.equal(
      readTestResponseField(ownerDetail.json(), 'order', 'netProfit'),
      profit,
    );
    assert.equal(
      readTestResponseField(ownerDetail.json(), 'order', 'deliveryFee'),
      '4.00',
    );

    const checkStaff = async (role: 'admin' | 'member', balance: string) => {
      const memberships = await session();
      assert.equal(memberships.get(shopId)?.role, role);
      assert.ok(
        memberships.get(shopId)?.permissions.includes('payments.record'),
      );
      assert.equal(
        memberships.get(shopId)?.permissions.includes('orders.view_profit'),
        false,
      );
      assert.equal(memberships.get(otherShopId)?.role, 'owner');
      assert.ok(
        memberships
          .get(otherShopId)
          ?.permissions.includes('orders.view_profit'),
      );

      const detail = await snapshot();
      assert.equal(detail.statusCode, 200, detail.body);
      assert.doesNotMatch(detail.body, financialFields);
      assert.equal(
        readTestResponseField(detail.json(), 'order', 'items', 0, 'unitPrice'),
        '46.00',
      );
      assert.equal(
        readTestResponseField(
          detail.json(),
          'order',
          'paymentSummary',
          'balanceDue',
        ),
        balance,
      );
      for (const route of [
        'orders',
        `orders/${orderId}`,
        'analytics/recent-orders',
      ]) {
        const response = await get(route);
        assert.equal(response.statusCode, 200, response.body);
        assert.doesNotMatch(response.body, financialFields);
        assert.match(response.body, /"totalAmount":"96\.00"/);
      }
      for (const route of [
        'analytics/dashboard',
        'analytics/inventory-value',
      ]) {
        const response = await get(route);
        assert.equal(response.statusCode, 403, response.body);
        assert.deepEqual(
          Object.keys(z.record(z.string(), z.unknown()).parse(response.json())),
          ['error'],
        );
      }
      return z
        .number()
        .parse(readTestResponseField(detail.json(), 'syncVersion'));
    };
    const base = await checkStaff('admin', '96.00');
    assert.equal((await get(`orders/${otherOrderId}`)).statusCode, 404);
    assert.equal(
      (await get(`orders/${orderId}`, staff, otherShopId)).statusCode,
      404,
    );
    assert.equal(
      (await get(`orders/${otherOrderId}`, staff, otherShopId)).statusCode,
      200,
    );
    assert.equal(
      (await get('analytics/dashboard', staff, otherShopId)).statusCode,
      200,
    );

    const command = (
      suffix: string,
      version: number,
      key: string,
      payload?: object,
    ) =>
      app.inject({
        method: 'POST',
        url: orderPath + suffix,
        payload,
        headers: {
          ...headers(staff),
          'x-sync-id': key,
          'x-sync-version': String(version + 10),
          'x-sync-base-version': String(version),
        },
      });
    const paymentKey = randomUUID();
    const payment = {
      kind: 'deposit',
      amount: '20.00',
      occurredAt: new Date().toISOString(),
    };
    const recorded = await command('/payments', base, paymentKey, payment);
    assert.equal(recorded.statusCode, 200, recorded.body);
    const deliveryKey = randomUUID();
    const delivered = await command('/verify', base + 10, deliveryKey);
    assert.equal(delivered.statusCode, 200, delivered.body);
    const downgrade = await app.inject({
      method: 'PATCH',
      url: `/api/v1/shop/team/members/${membershipId}`,
      headers: headers(owner),
      payload: { role: 'member' },
    });
    assert.equal(downgrade.statusCode, 204, downgrade.body);

    await checkStaff('member', '76.00');
    const denied = await command('/verify', base + 10, deliveryKey);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.deepEqual(
      Object.keys(z.record(z.string(), z.unknown()).parse(denied.json())),
      ['error'],
    );
    const replay = await command('/payments', base, paymentKey, payment);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), recorded.json());
    assert.doesNotMatch(replay.body, financialFields);
    assert.equal(
      readTestResponseField(
        (await snapshot()).json(),
        'order',
        'paymentHistory',
        'length',
      ),
      1,
    );
  } finally {
    await app.close();
    await connection`DELETE FROM order_payments WHERE order_id = ${orderId}`;
    await connection`DELETE FROM shops WHERE id IN (${shopId}, ${otherShopId})`;
    await connection`DELETE FROM users WHERE id IN (${owner.id}, ${staff.id})`;
    await connection.end();
    await appConnection.end();
  }
});
