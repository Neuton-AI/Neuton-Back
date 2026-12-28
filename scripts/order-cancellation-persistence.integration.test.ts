import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema/index.js';
import { getDatabaseErrorCode } from '../src/lib/dbErrors.js';
import { cancelProcessingOrder } from '../src/modules/orders/order-cancellation.persistence.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('cancellation keeps paid or produced orders and does not schedule object deletion', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const [unpaid, paid, made, noneSelected] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ] as const;
  const orderIds = [unpaid, paid, made, noneSelected];
  const recipe = randomUUID();
  const line = randomUUID();
  const userId = randomUUID();
  const cancel = (
    orderId: string,
    madeItems: boolean,
    stockItems: { orderItemId: string; quantity: number }[] = [],
  ) =>
    database.transaction((tx) =>
      cancelProcessingOrder(
        tx,
        { shopId, userId, orderId },
        { madeItems, stockItems },
      ),
    );
  try {
    await connection`INSERT INTO shops (country_code, id, name, slug, last_order_number) VALUES ('ES', ${shopId}, 'Cancellation', ${shopId}, 4)`;
    await connection`INSERT INTO users (id, email) VALUES (${userId}, ${`${userId}@example.test`})`;
    await database.insert(schema.orders).values(
      orderIds.map((id, index) => ({
        id,
        shopId,
        orderNumber: index + 1,
        totalAmount: '200.00',
        profitSnapshot: '200.00',
      })),
    );
    await database
      .insert(schema.recipes)
      .values({ id: recipe, shopId, name: 'Cake renamed', isActive: false });
    await database.insert(schema.orderItems).values({
      id: line,
      shopId,
      orderId: made,
      recipeId: recipe,
      quantity: '3.500',
      unitCost: '12.34',
      recipeName: 'Original cake',
      costComplete: false,
    });
    await database.insert(schema.orderPayments).values({
      orderId: paid,
      kind: 'deposit',
      amount: '50.00',
      occurredAt: new Date(),
    });
    await assert.rejects(
      cancel(unpaid, true, [{ orderItemId: line, quantity: 1 }]),
      { statusCode: 400 },
    );
    await assert.rejects(
      cancel(made, true, [{ orderItemId: line, quantity: 4 }]),
      { statusCode: 400 },
    );
    await assert.rejects(
      cancel(made, true, [{ orderItemId: line, quantity: 1.5 }]),
      { statusCode: 400 },
    );
    await assert.rejects(
      cancel(made, true, [
        { orderItemId: line, quantity: 1 },
        { orderItemId: line, quantity: 1 },
      ]),
      { statusCode: 400 },
    );

    await assert.rejects(
      database.transaction(async (tx) => {
        // Force the real stock insert to fail after the cancellation update.
        await tx.insert(schema.finishedStock).values({
          shopId,
          recipeId: recipe,
          sourceOrderItemId: line,
          quantityAdded: 1,
          quantityRemaining: 1,
          unitCost: '12.34',
          costComplete: false,
        });
        return cancelProcessingOrder(
          tx,
          { shopId, userId, orderId: made },
          {
            madeItems: true,
            stockItems: [{ orderItemId: line, quantity: 3 }],
          },
        );
      }),
      (error) => getDatabaseErrorCode(error) === '23505',
    );
    const [unchanged] =
      await connection`SELECT status, cancelled_at FROM orders WHERE id = ${made}`;
    assert.deepEqual(unchanged, { status: 'processing', cancelled_at: null });

    assert.equal(await cancel(unpaid, false), 'deleted');
    assert.equal(await cancel(paid, false), 'cancelled');
    assert.equal(
      await cancel(made, true, [{ orderItemId: line, quantity: 3 }]),
      'cancelled',
    );
    assert.equal(await cancel(noneSelected, true), 'cancelled');
    const [tombstone] =
      await connection`SELECT deleted FROM document_versions WHERE id = ${unpaid}`;
    assert.equal(tombstone?.deleted, true);
    const [shop] =
      await connection`SELECT last_order_number FROM shops WHERE id = ${shopId}`;
    assert.equal(shop?.last_order_number, 4);
    const [keptRow] =
      await connection`SELECT status, cancellation_made_items, cancelled_at, cancelled_by_user_id
      FROM orders WHERE id = ${paid}`;
    const kept = requireTestValue(keptRow);
    assert.equal(kept.status, 'cancelled');
    assert.equal(kept.cancellation_made_items, false);
    assert.equal(kept.cancelled_by_user_id, userId);
    assert.ok(kept.cancelled_at);
    const stock =
      await connection`SELECT recipe_id, quantity_added, quantity_remaining, unit_cost, cost_complete FROM finished_stock WHERE shop_id = ${shopId}`;
    assert.deepEqual(
      [...stock],
      [
        {
          recipe_id: recipe,
          quantity_added: 3,
          quantity_remaining: 3,
          unit_cost: '12.34',
          cost_complete: false,
        },
      ],
    );
    const stored =
      await connection`SELECT storage_path FROM storage_object_deletions WHERE shop_id = ${shopId} ORDER BY storage_path`;
    assert.equal(stored.length, 0);
    assert.equal(
      (await connection`SELECT id FROM order_payments WHERE order_id = ${paid}`)
        .length,
      1,
    );
  } finally {
    await connection`DELETE FROM finished_stock WHERE shop_id = ${shopId}`;
    await connection`DELETE FROM storage_object_deletions WHERE shop_id = ${shopId}`;
    await connection`DELETE FROM order_payments WHERE order_id = ${paid}`;
    await connection`DELETE FROM order_items WHERE shop_id = ${shopId}`;
    await connection`DELETE FROM shops WHERE id = ${shopId}`;
    await connection`DELETE FROM users WHERE id = ${userId}`;
    await connection.end();
  }
});
