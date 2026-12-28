import { z } from 'zod';
import { readTestResponseField } from './support/testResponse.js';
/**
 * Sequential per-shop order numbers against a live Postgres (N-105).
 *
 * `scripts/orders.test.ts` pins the statements the routes send; this file pins
 * what only a real database can prove — that parallel creates come out as one
 * gapless sequence, and that cancelling an order keeps its number out of
 * circulation instead of freeing it. Each case seeds its own shop in the
 * disposable PostgreSQL database and drops it afterwards.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { asc, eq, sql } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import {
  inventoryItems,
  orders,
  recipeIngredients,
  recipes,
  shops,
} from '../src/db/schema/index.js';
import { cancelProcessingOrder } from '../src/modules/orders/order-cancellation.persistence.js';
import { buildOrdersApp, SHOP_ID, USER_ID } from './support/ordersApp.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const skip = skipWithoutDisposableDatabase;

/**
 * A shop with one orderable recipe, starting from an empty sequence.
 *
 * The assertions below are absolute (`1`, `2`, `3` …), so a shop left behind by
 * an interrupted run is dropped rather than resumed: what is being proved is
 * the sequence from scratch, not the backfill.
 */
async function seedShop(): Promise<string> {
  await db.delete(shops).where(eq(shops.id, SHOP_ID));
  await db.execute(sql`delete from public.users where id = ${USER_ID}`);

  await db.execute(
    sql`insert into public.users (id, email, password_hash) VALUES (${USER_ID}, 'n105@example.com', 'unused-fixture-hash') on conflict do nothing`,
  );
  await db.insert(shops).values({
    id: SHOP_ID,
    countryCode: 'ES',
    name: 'N105 sequence shop',
    slug: `n105-sequence-${Date.now()}`,
  });

  const [flour] = await db
    .insert(inventoryItems)
    .values({
      shopId: SHOP_ID,
      name: 'Flour',
      rawMaterialName: 'Flour',
      unit: 'kg',
      averageUnitCost: '2.00',
      baseUnit: 'g',
      baseUnitAmount: '1000.000',
      baseUnitCost: '0.002000',
      baseUnitAverageCost: '0.002000',
    })
    .returning();
  if (!flour) throw new Error('fixture: inventory insert returned no row');

  const [recipe] = await db
    .insert(recipes)
    .values({ shopId: SHOP_ID, name: 'Focaccia', status: 'verified' })
    .returning();
  if (!recipe) throw new Error('fixture: recipe insert returned no row');

  await db.insert(recipeIngredients).values({
    shopId: SHOP_ID,
    recipeId: recipe.id,
    inventoryItemId: flour.id,
    extractedName: 'Flour',
    rawMaterialName: 'Flour',
    quantity: '1.000',
    rawSrcUnit: 'kg',
    baseUnit: 'g',
    baseUnitAmount: '1000.000',
  });

  return recipe.id;
}

/** The shop goes first so its orders, lines, recipes and stock cascade with it. */
async function dropShop(): Promise<void> {
  await db.delete(shops).where(eq(shops.id, SHOP_ID));
  await db.execute(sql`delete from public.users where id = ${USER_ID}`);
}

test('parallel creates come out as one gapless per-shop sequence', {
  skip,
}, async () => {
  const recipeId = await seedShop();
  const testApp = await buildOrdersApp('owner');
  testApp.use({ db: db });

  try {
    const PARALLEL = 10;
    const responses = await Promise.all(
      Array.from({ length: PARALLEL }, (_, index) =>
        testApp.app.inject({
          method: 'POST',
          url: '/api/v1/orders',
          payload: {
            customerName: `Order ${index}`,
            destinationAddress: 'Market Street',
            orderDate: '2026-11-20T12:00:00Z',
            deliveryDate: '2026-11-20',
            deliveryFee: '0.00',
            items: [{ recipeId, quantity: 1, expectedUnitPrice: '2.00' }],
          },
        }),
      ),
    );

    assert.deepEqual(
      responses
        .filter((response) => response.statusCode !== 201)
        .map((response) => ({
          status: response.statusCode,
          body: response.json(),
        })),
      [],
      'every concurrent create has to succeed for the sequence to mean anything',
    );

    const rows = await db
      .select({ orderNumber: orders.orderNumber })
      .from(orders)
      .where(eq(orders.shopId, SHOP_ID))
      .orderBy(asc(orders.orderNumber));

    assert.deepEqual(
      rows.map((row) => row.orderNumber),
      Array.from({ length: PARALLEL }, (_, index) => index + 1),
      'ten racing creates issued 1..10 exactly once each: no duplicate, no gap, no skip',
    );
  } finally {
    await testApp.close();
    await dropShop();
  }
});

test('a cancelled order keeps its number and it is never handed out again', {
  skip,
}, async () => {
  const recipeId = await seedShop();
  const testApp = await buildOrdersApp('owner');
  testApp.use({ db: db });

  const create = () =>
    testApp.app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      payload: {
        customerName: 'Voided sale',
        destinationAddress: 'Market Street',
        orderDate: '2026-11-20T12:00:00Z',
        deliveryDate: '2026-11-20',
        deliveryFee: '0.00',
        items: [{ recipeId, quantity: 1, expectedUnitPrice: '2.00' }],
      },
    });

  try {
    const first = await create();
    assert.equal(first.statusCode, 201);
    const issued = z
      .object({ id: z.string(), orderNumber: z.number() })
      .parse(readTestResponseField(first.json(), 'order'));
    assert.equal(issued.orderNumber, 1);

    const cancel = (orderId: string, madeItems: boolean) =>
      db.transaction((tx) =>
        cancelProcessingOrder(
          tx,
          { shopId: SHOP_ID, userId: USER_ID, orderId },
          { madeItems, stockItems: [] },
        ),
      );
    assert.equal(await cancel(issued.id, true), 'cancelled');

    const [voided] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, issued.id));
    assert.ok(voided, 'the row must survive the cancel');
    assert.equal(voided.status, 'cancelled');
    assert.equal(
      voided.orderNumber,
      1,
      'the void keeps the number it was issued',
    );

    const next = await create();
    assert.equal(next.statusCode, 201);
    assert.equal(
      readTestResponseField(next.json(), 'order', 'orderNumber'),
      2,
      'a cancelled number is out of circulation, not back in the pool',
    );

    const read = await testApp.app.inject({
      method: 'GET',
      url: `/api/v1/orders/${issued.id}`,
    });
    assert.equal(read.statusCode, 200);
    const shown = readTestResponseField(read.json(), 'order');
    assert.equal(readTestResponseField(shown, 'status'), 'cancelled');
    assert.equal(
      readTestResponseField(shown, 'orderNumber'),
      1,
      'the void stays readable, number and all',
    );
    assert.equal(
      await cancel(
        z.string().parse(readTestResponseField(next.json(), 'order', 'id')),
        false,
      ),
      'deleted',
    );
    assert.equal(
      readTestResponseField((await create()).json(), 'order', 'orderNumber'),
      3,
    );
  } finally {
    await testApp.close();
    await dropShop();
  }
});
