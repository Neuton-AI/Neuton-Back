import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { auditLogs, orders, shops, users } from '../src/db/schema/index.js';
import { OrdersPersistence } from '../src/modules/orders/orders.persistence.js';
import { OrdersService } from '../src/modules/orders/orders.service.js';
import {
  actorFor,
  buildNestOrdersApp,
  SHOP_ID,
} from './support/nestOrdersApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { buildSyncApplication } from './support/syncApp.js';
import { testDatabase } from './support/testDatabase.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const databaseUrl = testDatabaseUrl;
const ORDER_ID = '44444444-4444-4444-4444-444444444444';

test('delivery consumes two batches of converted flour exactly once', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  const recipeId = randomUUID();
  const orderId = randomUUID();
  const saltSku = randomUUID();
  const shop = { ...actorFor().shop, id: shopId, slug: shopId };
  const owner = await buildSyncApplication(database, shop, userId);
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  try {
    await database
      .insert(users)
      .values({ id: userId, email: `${userId}@example.test` });
    await database.insert(shops).values(shop);
    await database.insert(schema.recipes).values({
      id: recipeId,
      shopId,
      name: 'Bread',
      status: 'verified',
      yieldQuantity: '3',
    });
    const [flour] = await database
      .insert(schema.inventoryItems)
      .values({
        shopId,
        name: 'Flour',
        rawMaterialName: 'Flour',
        unit: 'g',
        baseUnit: 'g',
        currentQuantity: '200',
        baseUnitAmount: '200',
        baseUnitCost: '0.01',
        baseUnitAverageCost: '0.01',
      })
      .returning();
    const [salt] = await database
      .insert(schema.generalPrices)
      .values({
        countryCode: shop.countryCode,
        sku: saltSku,
        rawName: 'Salt',
        rawMaterialName: 'Salt',
        baseUnit: 'g',
        baseUnitAmount: '500',
        baseUnitCost: '0.01',
      })
      .returning();
    assert.ok(flour && salt);
    await database.insert(schema.recipeIngredients).values([
      {
        shopId,
        recipeId,
        inventoryItemId: flour.id,
        extractedName: 'Flour',
        rawMaterialName: 'Flour',
        quantity: '2',
        rawSrcUnit: 'cups',
        baseUnit: 'g',
        baseUnitAmount: '240',
        conversionMode: 'cache_hit',
      },
      {
        shopId,
        recipeId,
        generalPriceId: salt.id,
        extractedName: 'Salt',
        rawMaterialName: 'Salt',
        quantity: '10',
        rawSrcUnit: 'g',
        baseUnit: 'g',
        baseUnitAmount: '10',
      },
    ]);
    await database
      .insert(orders)
      .values({ id: orderId, shopId, orderNumber: 1, profitSnapshot: '5.00' });
    await database.insert(schema.orderItems).values({
      shopId,
      orderId,
      recipeId,
      recipeName: 'Bread',
      quantity: '6',
      costComplete: true,
      unitCost: '1.00',
      unitPrice: '2.00',
    });

    const recipeCosting = async () => {
      const response = await owner.inject({
        method: 'GET',
        url: `/api/v1/recipes/${recipeId}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return z
        .looseObject({
          ingredients: z.array(
            z.looseObject({ inventoryItemId: z.string().nullable() }),
          ),
        })
        .parse(readTestResponseField(response.json(), 'recipe', 'costing'));
    };
    const inventoryQuantity = async () => {
      const [row] = await database
        .select()
        .from(schema.inventoryItems)
        .where(eq(schema.inventoryItems.id, flour.id));
      return row?.currentQuantity;
    };
    assert.equal((await recipeCosting()).inStock, false);
    await database
      .update(schema.inventoryItems)
      .set({ currentQuantity: '500', baseUnitAmount: '500' })
      .where(eq(schema.inventoryItems.id, flour.id));
    assert.equal((await recipeCosting()).inStock, true);
    await assert.rejects(
      database.transaction(async (tx) => {
        await new OrdersPersistence(tx).verify(shopId, orderId);
        const [pending] = await tx
          .select()
          .from(schema.inventoryItems)
          .where(eq(schema.inventoryItems.id, flour.id));
        assert.equal(pending?.currentQuantity, '20.000');
        tx.rollback();
      }),
      /Rollback/,
    );
    assert.equal(await inventoryQuantity(), '500.000');
    const [before] = await database
      .select()
      .from(orders)
      .where(eq(orders.id, orderId));
    assert.equal(before?.status, 'processing');

    const [document] = await database.execute(
      sql`SELECT updated_at FROM document_versions WHERE id = ${orderId}`,
    );
    const base = Number(document?.updated_at);
    const command = {
      method: 'POST' as const,
      url: `/api/v1/orders/${orderId}/verify`,
      headers: {
        ...headers,
        'x-sync-id': randomUUID(),
        'x-sync-version': String(base + 100),
        'x-sync-base-version': String(base),
      },
    };
    const delivered = await owner.inject(command);
    assert.equal(delivered.statusCode, 200, delivered.body);
    assert.equal(
      readTestResponseField(delivered.json(), 'order', 'status'),
      'delivered',
    );
    assert.equal(await inventoryQuantity(), '20.000');
    assert.deepEqual((await owner.inject(command)).json(), delivered.json());
    assert.equal(await inventoryQuantity(), '20.000');
    const [after] = await database
      .select()
      .from(orders)
      .where(eq(orders.id, orderId));
    assert.deepEqual(after, { ...before, status: 'delivered' });
    const costing = await recipeCosting();
    const saved = requireTestValue(
      costing.ingredients.find((line) => line.inventoryItemId === flour.id),
    );
    assert.equal(saved.quantity, 2);
    assert.equal(saved.rawSrcUnit, 'cups');
    assert.equal(saved.baseUnitAmount, '240.000');
    assert.equal(costing.inStock, false);
  } finally {
    await owner.close();
    await database.delete(shops).where(eq(shops.id, shopId));
    await database
      .delete(schema.generalPrices)
      .where(eq(schema.generalPrices.sku, saltSku));
    await database.delete(users).where(eq(users.id, userId));
    await connection.end();
  }
});

test('Member can create and edit an order while fulfillment requires a separate grant', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  const recipeId = randomUUID();
  const shop = { ...actorFor().shop, id: shopId, slug: shopId };
  const member = await buildSyncApplication(database, shop, userId, 'member');
  const admin = await buildSyncApplication(database, shop, userId, 'admin');
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  try {
    await database.insert(users).values({
      id: userId,
      email: `${userId}@example.test`,
      passwordHash: 'fixture',
    });
    await database.insert(shops).values(shop);
    await database.insert(schema.recipes).values({
      id: recipeId,
      shopId,
      name: 'Bread',
      status: 'verified',
      prepTimeMinutes: 48,
    });
    const created = await member.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers,
      payload: {
        customerName: 'Dana',
        destinationAddress: 'Market Street',
        orderDate: '2026-11-20T12:00:00Z',
        deliveryDate: '2026-11-20',
        deliveryFee: '0.00',
        items: [{ recipeId, quantity: 1, expectedUnitPrice: '20.00' }],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(
      readTestResponseField(created.json(), 'order', 'status'),
      'processing',
    );
    const id = z
      .string()
      .parse(readTestResponseField(created.json(), 'order', 'id'));
    const url = `/api/v1/orders/${id}`;
    const snapshot = async () => {
      const response = await member.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'x-sync-snapshot': 'true' },
      });
      assert.equal(response.statusCode, 200, response.body);
      return z
        .looseObject({
          syncVersion: z.number(),
          order: z.looseObject({
            items: z.array(z.looseObject({ id: z.string() })),
          }),
        })
        .parse(response.json());
    };
    const initial = await snapshot();
    const lineId = requireTestValue(initial.order.items[0]).id;
    const command = (
      client: typeof member,
      path: string,
      base: number,
      payload?: object,
      mutationId = randomUUID(),
    ) =>
      client.inject({
        method: path ? 'POST' : 'PATCH',
        url: url + path,
        headers: {
          ...headers,
          'x-sync-id': mutationId,
          'x-sync-version': String(base + 100),
          'x-sync-base-version': String(base),
        },
        payload,
      });
    const edit = { deliveryFee: '4.00', items: [{ lineId, quantity: 2 }] };
    assert.equal(
      (
        await command(member, '', initial.syncVersion, {
          ...edit,
          status: 'cancelled',
          refundDue: '80.00',
        })
      ).statusCode,
      400,
    );
    const editKey = randomUUID();
    const edited = await command(
      member,
      '',
      initial.syncVersion,
      edit,
      editKey,
    );
    assert.equal(edited.statusCode, 200, edited.body);
    assert.doesNotMatch(
      edited.body,
      /"(?:netProfit|totalCost|unitCost|appliedProfitMargin)"\s*:/,
    );
    assert.equal(
      readTestResponseField(edited.json(), 'order', 'totalAmount'),
      '44.00',
    );
    assert.equal(
      readTestResponseField(
        edited.json(),
        'order',
        'paymentSummary',
        'balanceDue',
      ),
      '44.00',
    );
    const base = z
      .number()
      .parse(readTestResponseField(edited.json(), 'syncVersion'));
    const beforeDenials = await snapshot();
    const cancel = {
      madeItems: true,
      stockItems: [{ orderItemId: lineId, quantity: 1 }],
    };
    const undo = { confirmedMarkedByMistake: true };
    assert.equal(
      (await member.inject({ method: 'POST', url: `${url}/verify`, headers }))
        .statusCode,
      403,
    );
    assert.equal((await command(member, '/verify', base)).statusCode, 403);
    assert.equal(
      (await command(member, '/undo-delivery', base, undo)).statusCode,
      403,
    );
    assert.equal(
      (await command(member, '/cancel', base, cancel)).statusCode,
      403,
    );
    assert.deepEqual(await snapshot(), beforeDenials);
    assert.deepEqual(
      await database
        .select()
        .from(schema.finishedStock)
        .where(eq(schema.finishedStock.shopId, shopId)),
      [],
    );
    const receipts = await database
      .select()
      .from(schema.documentMutations)
      .where(eq(schema.documentMutations.shopId, shopId));
    assert.deepEqual(
      receipts.map((row) => row.id),
      [editKey],
    );
    const audits = await database
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, id));
    assert.deepEqual(audits.map((row) => row.eventType).sort(), [
      'ORDER_CREATED',
      'ORDER_UPDATED',
    ]);

    const verifyKey = randomUUID();
    const delivered = await command(
      admin,
      '/verify',
      base,
      undefined,
      verifyKey,
    );
    assert.equal(delivered.statusCode, 200, delivered.body);
    assert.equal(
      readTestResponseField(delivered.json(), 'order', 'status'),
      'delivered',
    );
    assert.equal(
      (await command(member, '/verify', base, undefined, verifyKey)).statusCode,
      403,
    );
    assert.equal((await command(member, '', base + 100, edit)).statusCode, 409);
    const reopened = await command(admin, '/undo-delivery', base + 100, undo);
    assert.equal(reopened.statusCode, 200, reopened.body);
    assert.equal(
      (await admin.inject({ method: 'DELETE', url, headers })).statusCode,
      404,
    );
    const canceled = await command(
      admin,
      '/cancel',
      z.number().parse(readTestResponseField(reopened.json(), 'syncVersion')),
      cancel,
    );
    assert.equal(canceled.statusCode, 200, canceled.body);
    assert.equal(
      readTestResponseField(canceled.json(), 'order', 'status'),
      'cancelled',
    );
    assert.equal(
      readTestResponseField(canceled.json(), 'stockAdded', 0, 'quantityAdded'),
      1,
    );
  } finally {
    await Promise.all([member.close(), admin.close()]);
    await database
      .delete(schema.finishedStock)
      .where(eq(schema.finishedStock.shopId, shopId));
    await database.delete(shops).where(eq(shops.id, shopId));
    await database.delete(users).where(eq(users.id, userId));
    await connection.end();
  }
});

test('undo delivery is scoped, versioned, audited, and replayable', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  const orderId = randomUUID();
  const otherShopId = randomUUID();
  const otherOrderId = randomUUID();
  const shop = { ...actorFor().shop, id: shopId, slug: shopId };
  const owner = await buildSyncApplication(database, shop, userId);
  const member = await buildSyncApplication(database, shop, userId, 'member');
  try {
    await database.insert(users).values({
      id: userId,
      email: `${userId}@example.test`,
      passwordHash: 'unused-fixture-hash',
    });
    await database
      .insert(shops)
      .values({ countryCode: 'ES', id: shopId, name: shop.name, slug: shopId });
    await database.insert(shops).values({
      countryCode: 'ES',
      id: otherShopId,
      name: 'Other shop',
      slug: otherShopId,
    });
    await database.insert(orders).values({
      id: otherOrderId,
      shopId: otherShopId,
      orderNumber: 1,
      status: 'delivered',
      profitSnapshot: '0.00',
    });
    const [before] = await database
      .insert(orders)
      .values({
        id: orderId,
        shopId,
        orderNumber: 1,
        status: 'delivered',
        totalAmount: '200.00',
        totalCost: '70.00',
        deliveryFee: '8.00',
        deliveryDate: '2026-11-23',
        profitSnapshot: '122.00',
      })
      .returning();
    const [document] = await database.execute(
      sql`SELECT updated_at FROM document_versions WHERE id = ${orderId}`,
    );
    const base = Number(requireTestValue(document).updated_at);
    const undo = (
      options: {
        id?: string;
        expected?: number;
        version?: number;
        payload?: object;
        app?: typeof owner;
        target?: string;
      } = {},
    ) =>
      (options.app ?? owner).inject({
        method: 'POST',
        url: `/api/v1/orders/${options.target ?? orderId}/undo-delivery`,
        headers: {
          cookie: '__Host-neuton-session=test-session',
          'x-shop-id': shopId,
          'x-sync-id': options.id ?? randomUUID(),
          'x-sync-version': String(options.version ?? base + 10),
          'x-sync-base-version': String(options.expected ?? base),
        },
        payload: options.payload ?? { confirmedMarkedByMistake: true },
      });
    assert.equal((await undo({ app: member })).statusCode, 403);
    assert.equal((await undo({ target: otherOrderId })).statusCode, 404);
    assert.equal((await undo({ target: randomUUID() })).statusCode, 404);
    assert.equal((await undo({ payload: {} })).statusCode, 400);
    assert.equal((await undo({ expected: base - 1 })).statusCode, 409);

    const mutationId = randomUUID();
    const success = await undo({ id: mutationId });
    assert.equal(success.statusCode, 200);
    assert.equal(
      readTestResponseField(success.json(), 'order', 'status'),
      'processing',
    );
    assert.equal(
      readTestResponseField(success.json(), 'syncVersion'),
      base + 10,
    );
    assert.deepEqual((await undo({ id: mutationId })).json(), success.json());
    assert.equal(
      (await undo({ id: mutationId, expected: base - 1 })).statusCode,
      409,
    );
    assert.equal(
      (await undo({ expected: base + 10, version: base + 20 })).statusCode,
      409,
    );
    const [after] = await database
      .select()
      .from(orders)
      .where(eq(orders.id, orderId));
    assert.deepEqual(after, { ...before, status: 'processing' });
    const audit = await database
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, orderId));
    assert.equal(audit.length, 1);
    const entry = requireTestValue(audit[0]);
    assert.equal(entry.eventType, 'ORDER_DELIVERY_UNDONE');
    assert.equal(entry.userId, userId);
    assert.deepEqual(entry.metadata, {
      from: 'delivered',
      to: 'processing',
    });
    assert.ok(entry.createdAt);
  } finally {
    await owner.close();
    await member.close();
    await database.delete(shops).where(eq(shops.id, shopId));
    await database.delete(shops).where(eq(shops.id, otherShopId));
    await database.delete(users).where(eq(users.id, userId));
    await connection.end();
  }
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// Pause verification after its real SELECT completes. The competing operation
// then commits before verification issues its UPDATE, deterministically exposing
// a stale-read race without sleeps or a query-result fake.
function pauseAfterSelect(
  target: object,
  selected: ReturnType<typeof deferred>,
  resume: ReturnType<typeof deferred>,
): object {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      if (key === 'then') {
        return (
          resolve: (rows: unknown) => void,
          reject: (error: unknown) => void,
        ) => {
          Promise.resolve(object)
            .then(async (rows) => {
              selected.resolve();
              await resume.promise;
              return rows;
            })
            .then(resolve, reject);
        };
      }
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, object, args);
          if (result && typeof result === 'object') {
            return pauseAfterSelect(result, selected, resume);
          }
          return result;
        };
      }
      return value;
    },
  });
}
test('Nest order verification preserves concurrent outcomes and defers effects until outer commit', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl), { max: 1 });
  const database = drizzle(connection, { schema });
  const app = await buildNestOrdersApp('owner');
  try {
    // These temporary tables are connection-local and never touch real tables.
    await connection`CREATE TEMP TABLE orders (LIKE public.orders INCLUDING DEFAULTS)`;
    const service = app.app.get(OrdersService);
    const actor = actorFor();
    for (const competitor of ['cancelled', 'delivered', 'deleted'] as const) {
      await connection`DELETE FROM orders`;
      await connection`INSERT INTO orders(id,order_number,shop_id,profit_snapshot) VALUES (${ORDER_ID},1,${SHOP_ID},0)`;
      const selected = deferred();
      const resume = deferred();
      app.use({
        db: testDatabase({
          select: (...args: Parameters<typeof database.select>) =>
            pauseAfterSelect(database.select(...args), selected, resume),
          transaction: database.transaction.bind(database),
        }),
      });
      const result = service.verify(actor, ORDER_ID);
      await Promise.race([
        selected.promise,
        result.then(() => {
          throw new Error('Verification ended before its read barrier');
        }),
      ]);
      if (competitor === 'cancelled') {
        await connection`UPDATE orders SET status = 'cancelled', cancellation_made_items = false, cancelled_at = now() WHERE id = ${ORDER_ID}`;
      } else if (competitor === 'delivered') {
        await connection`UPDATE orders SET status = 'delivered' WHERE id = ${ORDER_ID}`;
      } else {
        await connection`DELETE FROM orders WHERE id = ${ORDER_ID}`;
      }
      resume.resolve();
      await assert.rejects(
        result,
        { statusCode: 409, code: 'CONFLICT' },
        `${competitor} must win over the stale verification`,
      );
      const [stored] = await database.select().from(orders);
      assert.equal(
        stored?.status,
        competitor === 'deleted' ? undefined : competitor,
      );
    }

    // Transaction-bound services queue audit effects for the owner of the outer commit.
    await connection`DELETE FROM orders`;
    await connection`INSERT INTO orders(id,order_number,shop_id,profit_snapshot) VALUES (${ORDER_ID},1,${SHOP_ID},0)`;
    const effects: (() => Promise<void>)[] = [];
    const auditCount = app.audits.length;
    const legacyInfoLogs: unknown[] = [];
    actor.log = {
      ...actor.log,
      info: (...args: unknown[]) => {
        legacyInfoLogs.push(args);
      },
    };
    await assert.rejects(
      database.transaction(async (tx) => {
        await service
          .inTransaction(tx, (effect) => effects.push(effect))
          .verify(actor, ORDER_ID);
        assert.equal(app.audits.length, auditCount);
        assert.equal(legacyInfoLogs.length, 0);
        throw new Error('rollback outer sync');
      }),
      /rollback outer sync/,
    );
    const [rolledBack] = await database.select().from(orders);
    assert.equal(rolledBack?.status, 'processing');
    assert.equal(app.audits.length, auditCount);
    assert.equal(legacyInfoLogs.length, 0);
    assert.equal(effects.length, 1);
    effects.length = 0; // Outer rollback discards deferred effects.
    await database.transaction(async (tx) => {
      await service
        .inTransaction(tx, (effect) => effects.push(effect))
        .verify(actor, ORDER_ID);
      assert.equal(app.audits.length, auditCount);
      assert.equal(legacyInfoLogs.length, 0);
    });
    for (const effect of effects) await effect();
    assert.equal(app.audits.length, auditCount + 1);
    assert.equal(legacyInfoLogs.length, 0);
  } finally {
    await app.close();
    await connection.end();
  }
});
