import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('finished stock belongs to a saved line and retained cancellations require a production decision', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const db = postgres(requireTestValue(testDatabaseUrl));
  try {
    await db.begin(async (tx) => {
      const shop = randomUUID();
      const other = randomUUID();
      const order = randomUUID();
      const recipe = randomUUID();
      const otherRecipe = randomUUID();
      const line = randomUUID();
      const crossShopLine = randomUUID();
      await tx`INSERT INTO shops (country_code, id, name, slug) VALUES ('ES', ${shop}, 'Stock', ${shop}), ('ES', ${other}, 'Other', ${other})`;
      await assert.rejects(
        tx.savepoint(
          (
            save,
          ) => save`INSERT INTO orders (shop_id, order_number, status, profit_snapshot)
        VALUES (${shop}, 1, 'cancelled', 0)`,
        ),
        { constraint_name: 'orders_cancellation_details_check' },
      );
      await assert.rejects(
        tx.savepoint(
          (
            save,
          ) => save`INSERT INTO orders (shop_id, order_number, profit_snapshot, cancellation_made_items)
        VALUES (${shop}, 1, 0, false)`,
        ),
        { constraint_name: 'orders_cancellation_details_check' },
      );
      const [cancelled] =
        await tx`INSERT INTO orders (id, shop_id, order_number, status, profit_snapshot, cancellation_made_items, cancelled_at)
        VALUES (${order}, ${shop}, 1, 'cancelled', 0, true, now()) RETURNING cancellation_made_items, cancelled_by_user_id`;
      assert.deepEqual(cancelled, {
        cancellation_made_items: true,
        cancelled_by_user_id: null,
      });
      await tx`INSERT INTO recipes (id, shop_id, name) VALUES (${recipe}, ${shop}, 'Bread'), (${otherRecipe}, ${other}, 'Cake')`;
      await tx`INSERT INTO order_items (id, shop_id, order_id, recipe_id, recipe_name, quantity, cost_complete) VALUES
        (${line}, ${shop}, ${order}, ${recipe}, 'Bread', 3.75, true), (${crossShopLine}, ${other}, ${order}, ${otherRecipe}, 'Cake', 3, false)`;
      const addStock = (
        source: string,
        shopId: string,
        recipeId: string,
        added: number,
        remaining: number,
      ) =>
        tx.savepoint(
          (save) => save`
        INSERT INTO finished_stock (shop_id, recipe_id, source_order_item_id, quantity_added, quantity_remaining, unit_cost, cost_complete)
        VALUES (${shopId}, ${recipeId}, ${source}, ${added}, ${remaining}, 12.34, true) RETURNING quantity_remaining, cost_complete`,
        );
      await assert.rejects(addStock(line, shop, recipe, 3, 4), {
        code: '23514',
      });
      await assert.rejects(addStock(line, shop, recipe, 0, 0), {
        code: '23514',
      });
      await assert.rejects(addStock(line, shop, otherRecipe, 1, 1), {
        code: '23503',
      });
      await assert.rejects(addStock(crossShopLine, other, otherRecipe, 1, 1), {
        code: '23503',
      });
      const [stock] = await addStock(line, shop, recipe, 3, 3);
      assert.deepEqual(stock, { quantity_remaining: 3, cost_complete: true });
      await assert.rejects(addStock(line, shop, recipe, 1, 1), {
        code: '23505',
      });
      await assert.rejects(
        tx.savepoint(
          (save) => save`DELETE FROM order_items WHERE id = ${line}`,
        ),
        { constraint_name: 'finished_stock_source_line_fk' },
      );

      await tx`DELETE FROM finished_stock WHERE shop_id = ${shop}`;
      await tx`DELETE FROM order_items WHERE id IN (${line}, ${crossShopLine})`;
      await tx`DELETE FROM shops WHERE id IN (${shop}, ${other})`;
    });
  } finally {
    await db.end();
  }
});
