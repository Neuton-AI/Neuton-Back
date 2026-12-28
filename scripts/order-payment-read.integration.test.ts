import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { TEST_SHOP } from './support/nestOrdersApp.js';
import {
  orderPaymentHistory,
  orderPaymentSummary,
} from './support/orderPaymentTestResponse.js';
import { requireTestValue } from './support/requireTestValue.js';
import { buildSyncApplication } from './support/syncApp.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const readableOrder = z.looseObject({
  id: z.string(),
  items: z.array(z.looseObject({ unitPrice: z.string() })).optional(),
});

const readableOrderPayload = z.object({
  order: readableOrder.optional(),
  orders: z.array(readableOrder).optional(),
});

test('order list, detail, and sync snapshots agree on payment state and handle an empty ledger', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const otherShopId = randomUUID();
  const shop = { ...TEST_SHOP, id: shopId, slug: shopId };
  const app = await buildSyncApplication(
    database,
    shop,
    randomUUID(),
    'member',
  );
  const admin = await buildSyncApplication(
    database,
    shop,
    randomUUID(),
    'admin',
  );
  const owner = await buildSyncApplication(
    database,
    shop,
    randomUUID(),
    'owner',
  );
  const paid = randomUUID();
  const cancelled = randomUUID();
  const noPayments = randomUUID();
  const zero = randomUUID();
  const foreign = randomUUID();
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  try {
    await connection`INSERT INTO shops (country_code, id, name, slug) VALUES ('ES', ${shopId}, 'Payment reads', ${shopId}), ('ES', ${otherShopId}, 'Other shop', ${otherShopId})`;
    await connection`INSERT INTO orders (id, shop_id, order_number, total_amount, status, profit_snapshot, cancellation_made_items, cancelled_at) VALUES
      (${paid}, ${shopId}, 1, 200, 'processing', 110, NULL, NULL), (${cancelled}, ${shopId}, 2, 200, 'cancelled', 200, false, now()),
      (${noPayments}, ${shopId}, 3, 21.15, 'delivered', 21.15, NULL, NULL), (${zero}, ${shopId}, 4, 0, 'processing', 0, NULL, NULL),
      (${foreign}, ${otherShopId}, 1, 90, 'delivered', 90, NULL, NULL)`;
    await connection`INSERT INTO order_payments (order_id, kind, amount, occurred_at) VALUES
      (${paid}, 'payment', 150, '2026-11-22T12:00:00Z'), (${paid}, 'deposit', 50, '2026-11-21T12:00:00Z'),
      (${cancelled}, 'deposit', 10.01, '2026-11-21T12:00:00Z'), (${foreign}, 'payment', 90, '2026-11-22T12:00:00Z')`;
    await connection`UPDATE orders SET total_cost = 80, delivery_fee = 10, applied_profit_margin = 35 WHERE id = ${paid}`;
    const recipeId = randomUUID();
    await database
      .insert(schema.recipes)
      .values({ id: recipeId, shopId, name: 'Test cake' });
    await database.insert(schema.orderItems).values({
      orderId: paid,
      shopId,
      recipeId,
      recipeName: 'Test cake',
      quantity: '1',
      unitCost: '80.00',
      unitPrice: '190.00',
      costComplete: true,
    });

    for (const [role, client] of [
      ['owner', owner],
      ['admin', admin],
      ['member', app],
    ] as const) {
      for (const [url, requestHeaders] of [
        ['/api/v1/orders', headers],
        ['/api/v1/analytics/recent-orders', headers],
        [`/api/v1/orders/${paid}`, headers],
        [`/api/v1/orders/${paid}`, { ...headers, 'x-sync-snapshot': 'true' }],
      ] as const) {
        const response = await client.inject({
          method: 'GET',
          url,
          headers: requestHeaders,
        });
        assert.equal(response.statusCode, 200, response.body);
        const payload = readableOrderPayload.parse(response.json());
        const order =
          payload.order ?? payload.orders?.find((row) => row.id === paid);
        assert.ok(order);
        assert.equal('documentUrl' in order, false);
        assert.equal('sources' in order, false);
        assert.equal(order.totalAmount, '200.00');
        const items = order.items;
        if (items) {
          assert.equal(requireTestValue(items[0]).unitPrice, '190.00');
        }
        if (role === 'owner') {
          assert.equal(order.netProfit, 110);
          assert.equal(order.appliedProfitMargin, '35.00');
        } else {
          assert.doesNotMatch(
            response.body,
            /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
          );
        }
        assert.notEqual(
          payload.orders?.some((row) => row.id === foreign),
          true,
        );
      }
      const foreignDetail = await client.inject({
        method: 'GET',
        url: `/api/v1/orders/${foreign}`,
        headers,
      });
      assert.equal(foreignDetail.statusCode, 404);
    }

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/orders',
      headers,
    });
    assert.equal(list.statusCode, 200);
    assert.equal(readTestResponseField(list.json(), 'total'), 4);
    const orderList = z
      .object({
        orders: z.array(
          readableOrder.extend({ paymentSummary: orderPaymentSummary }),
        ),
      })
      .parse(list.json());
    const expected = [
      [paid, 'paid'],
      [cancelled, 'pending_refund'],
      [noPayments, 'unpaid'],
      [zero, 'paid'],
    ] as const;
    for (const [id, status] of expected) {
      const url = `/api/v1/orders/${id}`;
      const summaryFromList = requireTestValue(
        orderList.orders.find((order) => order.id === id),
      );
      assert.equal(summaryFromList.paymentSummary.status, status);
      assert.equal('paymentHistory' in summaryFromList, false);
      const detail = await app.inject({ method: 'GET', url, headers });
      assert.equal(detail.statusCode, 200);
      const { order } = z
        .object({
          order: readableOrder.extend({ paymentHistory: orderPaymentHistory }),
        })
        .parse(detail.json());
      assert.deepEqual(order.paymentSummary, summaryFromList.paymentSummary);
      const snapshot = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'x-sync-snapshot': 'true' },
      });
      assert.equal(snapshot.statusCode, 200);
      assert.ok(
        z
          .number()
          .parse(readTestResponseField(snapshot.json(), 'syncVersion')) > 0,
      );
      assert.deepEqual(readTestResponseField(snapshot.json(), 'order'), order);
      if (id === noPayments) assert.deepEqual(order.paymentHistory, []);
      if (id === paid)
        assert.deepEqual(
          order.paymentHistory.map((row) => row.kind),
          ['deposit', 'payment'],
        );
      if (id === cancelled)
        assert.equal(order.paymentSummary.refundDue, '10.01');
    }
    const outOfScope = await app.inject({
      method: 'GET',
      url: `/api/v1/orders/${foreign}`,
      headers,
    });
    assert.equal(outOfScope.statusCode, 404);
  } finally {
    await Promise.all([app.close(), admin.close(), owner.close()]);
    await connection`DELETE FROM order_payments WHERE order_id IN (${paid}, ${cancelled}, ${foreign})`;
    await connection`DELETE FROM order_items WHERE order_id = ${paid}`;
    await connection`DELETE FROM shops WHERE id IN (${shopId}, ${otherShopId})`;
    await connection.end();
  }
});
