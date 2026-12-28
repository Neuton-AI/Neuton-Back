import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { AnalyticsPersistence } from '../src/modules/analytics/analytics.persistence.js';
import { TEST_SHOP } from './support/nestOrdersApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { buildSyncApplication } from './support/syncApp.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const lifecycleResponse = z.looseObject({
  syncVersion: z.number(),
  outcome: z.string().optional(),
  stockAdded: z.array(z.looseObject({ quantityAdded: z.number() })).optional(),
  order: z.looseObject({
    netProfit: z.number().nullable().optional(),
    totalAmount: z.string(),
    paymentSummary: z.looseObject({
      status: z.string(),
      balanceDue: z.string(),
      refundDue: z.string(),
    }),
    paymentHistory: z.array(
      z.looseObject({ kind: z.string(), amount: z.string() }),
    ),
  }),
});

test('cancellation removes a sale once and recording the refund or undoing delivery preserves reporting', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  const orderId = randomUUID();
  const deliveredId = randomUUID();
  const recipeId = randomUUID();
  const lineId = randomUUID();
  const shop = { ...TEST_SHOP, id: shopId, slug: shopId };
  const owner = await buildSyncApplication(database, shop, userId);
  const admin = await buildSyncApplication(database, shop, userId, 'admin');
  const member = await buildSyncApplication(database, shop, userId, 'member');
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  const occurredAt = '2026-11-23T10:00:00.000Z';
  const date = new Date(occurredAt);
  const analytics = new AnalyticsPersistence({ db: database, now: () => date });
  const dashboard = () => analytics.dashboard(shopId, '30d');
  const path = (id: string) => `/api/v1/orders/${id}`;
  const snapshot = async (id = orderId, client = owner) => {
    const response = await client.inject({
      method: 'GET',
      url: path(id),
      headers: { ...headers, 'x-sync-snapshot': 'true' },
    });
    assert.equal(response.statusCode, 200, response.body);
    return lifecycleResponse.parse(response.json());
  };
  const send = (
    client: typeof owner,
    id: string,
    route: string,
    base: number,
    payload: object,
    syncId = randomUUID(),
  ) =>
    client.inject({
      method: route ? 'POST' : 'PATCH',
      url: path(id) + route,
      payload,
      headers: {
        ...headers,
        'x-sync-id': syncId,
        'x-sync-base-version': String(base),
        'x-sync-version': String(base + 100),
      },
    });
  const mutate = async (
    id: string,
    route: string,
    base: number,
    payload: object,
    syncId = randomUUID(),
  ) => {
    const response = await send(owner, id, route, base, payload, syncId);
    assert.equal(response.statusCode, 200, response.body);
    return lifecycleResponse.parse(response.json());
  };

  try {
    await database.insert(schema.users).values({
      id: userId,
      email: `${userId}@example.test`,
      passwordHash: 'fixture',
    });
    await database.insert(schema.shops).values(shop);
    await database
      .insert(schema.recipes)
      .values({ id: recipeId, shopId, name: 'Honey Cake' });
    await database.insert(schema.orders).values([
      {
        id: orderId,
        shopId,
        orderNumber: 1,
        orderDate: date,
        status: 'processing',
        totalAmount: '200.00',
        totalCost: '80.00',
        deliveryFee: '10.00',
        profitSnapshot: '110.00',
      },
      {
        id: deliveredId,
        shopId,
        orderNumber: 2,
        orderDate: date,
        status: 'delivered',
        totalAmount: '100.00',
        totalCost: '40.00',
        deliveryFee: '5.00',
        profitSnapshot: '55.00',
      },
    ]);
    await database.insert(schema.orderItems).values({
      id: lineId,
      orderId,
      shopId,
      recipeId,
      recipeName: 'Honey Cake',
      quantity: '10.000',
      unitPrice: '19.00',
      unitCost: '8.00',
      costComplete: true,
    });
    await database.insert(schema.orderPayments).values({
      orderId: deliveredId,
      kind: 'payment',
      amount: '100.00',
      occurredAt: date,
    });

    const start = await snapshot();
    const depositKey = randomUUID();
    const depositInput = { kind: 'deposit', amount: '50.00', occurredAt };
    const deposit = await mutate(
      orderId,
      '/payments',
      start.syncVersion,
      depositInput,
      depositKey,
    );
    assert.equal(deposit.order.netProfit, 110);
    const replay = await send(
      admin,
      orderId,
      '/payments',
      start.syncVersion,
      depositInput,
      depositKey,
    );
    assert.equal(replay.statusCode, 200, replay.body);
    assert.doesNotMatch(
      replay.body,
      /"(?:netProfit|appliedProfitMargin|totalCost|unitCost)"\s*:/,
    );
    const replayed = lifecycleResponse.parse(replay.json());
    assert.equal(replayed.syncVersion, deposit.syncVersion);
    assert.deepEqual(
      replayed.order.paymentSummary,
      deposit.order.paymentSummary,
    );
    assert.deepEqual(
      replayed.order.paymentHistory,
      deposit.order.paymentHistory,
    );
    const stale = await send(
      admin,
      orderId,
      '/payments',
      start.syncVersion,
      depositInput,
    );
    assert.equal(stale.statusCode, 409, stale.body);
    assert.doesNotMatch(
      stale.body,
      /"(?:netProfit|appliedProfitMargin|totalCost|unitCost)"\s*:/,
    );
    assert.deepEqual(
      (await snapshot()).order.paymentHistory,
      deposit.order.paymentHistory,
    );
    const paid = await mutate(orderId, '/payments', deposit.syncVersion, {
      kind: 'payment',
      amount: '150.00',
      occurredAt,
    });
    const edited = await mutate(orderId, '', paid.syncVersion, {
      deliveryFee: '50.00',
      items: [{ lineId, quantity: 10 }],
    });
    assert.equal(edited.order.totalAmount, '240.00');
    assert.equal(edited.order.paymentSummary.balanceDue, '40.00');
    assert.deepEqual(edited.order.paymentHistory, paid.order.paymentHistory);
    const beforeCancel = await dashboard();
    assert.equal(beforeCancel.summary.revenue, 340);
    assert.equal(beforeCancel.summary.netProfit, 165);
    assert.equal(beforeCancel.summary.orderCount, 2);

    const editedSnapshot = await snapshot(orderId, admin);
    assert.equal(editedSnapshot.syncVersion, edited.syncVersion);
    assert.deepEqual(
      editedSnapshot.order.paymentHistory,
      edited.order.paymentHistory,
    );
    assert.equal(editedSnapshot.order.totalAmount, edited.order.totalAmount);

    const decision = {
      madeItems: true,
      stockItems: [{ orderItemId: lineId, quantity: 6 }],
    };
    const cancelKey = randomUUID();
    const canceled = await mutate(
      orderId,
      '/cancel',
      edited.syncVersion,
      decision,
      cancelKey,
    );
    assert.equal(canceled.outcome, 'cancelled');
    assert.equal(canceled.order.paymentSummary.refundDue, '200.00');
    const stockAdded = requireTestValue(canceled.stockAdded);
    assert.equal(stockAdded.length, 1);
    assert.equal(stockAdded.at(0)?.quantityAdded, 6);
    assert.deepEqual(
      await mutate(orderId, '/cancel', edited.syncVersion, decision, cancelKey),
      canceled,
    );
    const afterCancel = await dashboard();
    assert.equal(afterCancel.summary.revenue, 100);
    assert.equal(afterCancel.summary.netProfit, 55);
    assert.equal(afterCancel.summary.orderCount, 1);

    const refundKey = randomUUID();
    const refunded = await mutate(
      orderId,
      '/refund',
      canceled.syncVersion,
      { occurredAt },
      refundKey,
    );
    assert.equal(refunded.order.paymentSummary.status, 'refunded');
    assert.deepEqual(
      refunded.order.paymentHistory
        .filter(({ kind }) => kind === 'refund')
        .map(({ amount }) => amount),
      ['200.00'],
    );
    assert.deepEqual(
      await mutate(
        orderId,
        '/refund',
        canceled.syncVersion,
        { occurredAt },
        refundKey,
      ),
      refunded,
    );
    const deniedReplay = await send(
      member,
      orderId,
      '/refund',
      canceled.syncVersion,
      { occurredAt },
      refundKey,
    );
    assert.equal(deniedReplay.statusCode, 403, deniedReplay.body);
    assert.doesNotMatch(
      deniedReplay.body,
      /"(?:netProfit|appliedProfitMargin|totalCost|unitCost)"\s*:/,
    );
    const refundedSnapshot = await snapshot(orderId, admin);
    assert.equal(refundedSnapshot.syncVersion, refunded.syncVersion);
    assert.deepEqual(
      refundedSnapshot.order.paymentHistory,
      refunded.order.paymentHistory,
    );
    assert.deepEqual(
      refundedSnapshot.order.paymentSummary,
      refunded.order.paymentSummary,
    );
    assert.deepEqual(await dashboard(), afterCancel);

    const delivered = await snapshot(deliveredId);
    const undone = await mutate(
      deliveredId,
      '/undo-delivery',
      delivered.syncVersion,
      { confirmedMarkedByMistake: true },
    );
    assert.deepEqual(undone.order, {
      ...delivered.order,
      status: 'processing',
    });
    assert.deepEqual(await dashboard(), afterCancel);
    const stock =
      await connection`SELECT quantity_added, quantity_remaining FROM finished_stock WHERE shop_id = ${shopId}`;
    assert.deepEqual(
      [...stock],
      [{ quantity_added: 6, quantity_remaining: 6 }],
    );
  } finally {
    await Promise.all([owner.close(), admin.close(), member.close()]);
    await connection`DELETE FROM finished_stock WHERE shop_id = ${shopId}`;
    await connection`DELETE FROM order_payments WHERE order_id IN (${orderId}, ${deliveredId})`;
    await connection`DELETE FROM order_items WHERE shop_id = ${shopId}`;
    await connection`DELETE FROM shops WHERE id = ${shopId}`;
    await connection`DELETE FROM users WHERE id = ${userId}`;
    await connection.end();
  }
});
