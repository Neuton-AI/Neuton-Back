import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { z } from 'zod';
import { getDatabaseErrorCode } from '../src/lib/dbErrors.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('the clean schema requires explicit profit, saved names and completeness', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const shopId = randomUUID();
  const orderId = randomUUID();
  const recipeId = randomUUID();
  try {
    await sql.begin(async (tx) => {
      await tx`INSERT INTO shops (country_code, id, name, slug) VALUES ('ES', ${shopId}, 'Snapshot shop', ${shopId})`;
      await tx`INSERT INTO recipes (id, shop_id, name) VALUES (${recipeId}, ${shopId}, 'Bread')`;
      const notNull = (error: unknown) =>
        getDatabaseErrorCode(error) === '23502';
      await assert.rejects(
        tx.savepoint(
          (sp) =>
            sp`INSERT INTO orders (shop_id, order_number) VALUES (${shopId}, 1)`,
        ),
        notNull,
      );
      await assert.rejects(
        tx.savepoint(
          (sp) =>
            sp`INSERT INTO orders (shop_id, order_number, profit_snapshot) VALUES (${shopId}, 1, NULL)`,
        ),
        notNull,
      );
      const [order] =
        await tx`INSERT INTO orders (id, shop_id, order_number, profit_snapshot, delivery_date)
        VALUES (${orderId}, ${shopId}, 1, 0, '2024-02-29') RETURNING profit_snapshot`;
      assert.equal(order?.profit_snapshot, '0.00');
      for (const timezone of ['Pacific/Kiritimati', 'America/Los_Angeles']) {
        await tx`SELECT set_config('TimeZone', ${timezone}, true)`;
        const [saved] =
          await tx`SELECT delivery_date::text AS day FROM orders WHERE id = ${orderId}`;
        assert.equal(saved?.day, '2024-02-29');
      }

      await assert.rejects(
        tx.savepoint(
          (sp) =>
            sp`INSERT INTO order_items (shop_id, order_id, recipe_id, cost_complete)
          VALUES (${shopId}, ${orderId}, ${recipeId}, false)`,
        ),
        notNull,
      );
      await assert.rejects(
        tx.savepoint(
          (sp) =>
            sp`INSERT INTO order_items (shop_id, order_id, recipe_id, recipe_name)
          VALUES (${shopId}, ${orderId}, ${recipeId}, 'Bread')`,
        ),
        notNull,
      );
      const lines = z
        .array(z.object({ id: z.string(), cost_complete: z.boolean() }))
        .parse(
          await tx`INSERT INTO order_items (shop_id, order_id, recipe_id, recipe_name, cost_complete)
        VALUES (${shopId}, ${orderId}, ${recipeId}, 'Bread', true), (${shopId}, ${orderId}, ${recipeId}, 'Bread', false)
        RETURNING id, cost_complete`,
        );
      assert.deepEqual(lines.map((line) => line.cost_complete).sort(), [
        false,
        true,
      ]);

      await assert.rejects(
        tx.savepoint(
          (sp) =>
            sp`INSERT INTO finished_stock (shop_id, recipe_id, source_order_item_id, quantity_added, quantity_remaining, unit_cost)
          VALUES (${shopId}, ${recipeId}, ${requireTestValue(lines[0]).id}, 1, 1, 0)`,
        ),
        notNull,
      );
    });
  } finally {
    await sql`DELETE FROM order_items WHERE shop_id = ${shopId}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql.end({ timeout: 5 });
  }
});
