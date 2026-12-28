import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('changing a linked price advances the recipe revision and leaves unrelated documents unchanged', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const shopId = randomUUID();
  const recipeId = randomUUID();
  const deletedRecipeId = randomUUID();
  const orderId = randomUUID();
  try {
    await connection.begin(async (tx) => {
      await tx`INSERT INTO shops (id, name, slug, country_code) VALUES (${shopId}, 'Recipe pricing', ${shopId}, 'ES')`;
      await tx`SELECT set_config('neuton.sync_version', '9999999999999', true)`;
      await tx`INSERT INTO recipes (id, shop_id, name)
        VALUES (${recipeId}, ${shopId}, 'Bread'), (${deletedRecipeId}, ${shopId}, 'Cake')`;
      await tx`SELECT set_config('neuton.sync_version', '', true)`;
      await tx`DELETE FROM recipes WHERE id = ${deletedRecipeId}`;
      await tx`INSERT INTO orders (id, shop_id, order_number, profit_snapshot)
        VALUES (${orderId}, ${shopId}, 1, 0)`;

      const [price] = await tx<{ id: string }[]>`INSERT INTO general_prices (
        manual_shop_id, raw_name, raw_material_name, base_unit, base_unit_amount, base_unit_cost
      ) VALUES (${shopId}, 'Flour', 'flour', 'g', 500, 0.01) RETURNING id`;
      assert.ok(price);
      await tx`INSERT INTO recipe_ingredients (
        shop_id, recipe_id, extracted_name, raw_material_name, quantity, raw_src_unit, general_price_id
      ) VALUES (${shopId}, ${recipeId}, 'Flour', 'flour', 100, 'g', ${price.id})`;

      const versions = async () =>
        new Map(
          (
            await tx<
              {
                id: string;
                updated_at: string;
                change_revision: string;
                deleted: boolean;
              }[]
            >`SELECT id, updated_at::text, change_revision::text, deleted FROM document_versions WHERE shop_id = ${shopId}`
          ).map((version) => [version.id, version]),
        );
      const before = await versions();
      assert.equal(before.size, 3);
      assert.equal(before.get(deletedRecipeId)?.deleted, true);
      await tx`UPDATE general_prices SET base_unit_cost = 0.02 WHERE id = ${price.id}`;
      const after = await versions();
      const previous = before.get(recipeId);
      const current = after.get(recipeId);
      assert.ok(previous && current);
      assert.equal(
        BigInt(current.updated_at),
        BigInt(previous.updated_at) + 1n,
      );
      assert.ok(
        BigInt(current.change_revision) > BigInt(previous.change_revision),
      );
      assert.equal(current.deleted, false);
      assert.deepEqual(after.get(orderId), before.get(orderId));
      assert.deepEqual(after.get(deletedRecipeId), before.get(deletedRecipeId));

      await tx`DELETE FROM shops WHERE id = ${shopId}`;
    });
  } finally {
    await connection.end({ timeout: 5 });
  }
});
