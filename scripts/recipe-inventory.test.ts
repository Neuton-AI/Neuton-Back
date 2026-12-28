import assert from 'node:assert/strict';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { resolveRecipeInventoryLinks } from '../src/lib/recipeInventory.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const rows = [
  ['b', 'Descriptive flour', ' Wheat   FLOUR ', 'shop-a'],
  ['a', 'Other brand', 'wheat flour', 'shop-a'],
  ['c', '  RAW flour ', 'unrelated', 'shop-a'],
  ['d', 'Foreign only', 'foreign material', 'shop-b'],
  ['e', '', '', 'shop-a'],
];

test('recipe matching is exact, normalized, material-first, deterministic and shop scoped', async () => {
  for (const candidates of [rows, [...rows].reverse()]) {
    const db = drizzle((sql, params) =>
      asyncTestResult(() => {
        assert.match(sql, /where "inventory_items"\."shop_id" = \$1/);
        assert.deepEqual(params, ['shop-a']);
        return {
          rows: candidates
            .filter((row) => row[3] === params[0])
            .map((row) => row.slice(0, 3)),
        };
      }),
    );
    const links = await resolveRecipeInventoryLinks(db, 'shop-a', [
      { rawMaterialName: 'wheat flour', extractedName: 'raw flour' },
      { rawMaterialName: 'missing', extractedName: ' RAW\tflour ' },
      { rawMaterialName: 'foreign material', extractedName: 'Foreign only' },
      { rawMaterialName: ' ', extractedName: '\t' },
      { extractedName: 'raw flour' },
      { rawMaterialName: 'wheat', extractedName: 'flour' },
      { rawMaterialName: 'wheat flour', extractedName: 'different line' },
    ]);
    assert.deepEqual(links, ['a', 'c', null, null, 'c', null, 'a']);
  }
});

test('a recipe stores repeated linked and unlinked ingredients with their own quantities and units', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { default: postgres } = await import('postgres');
  const { randomUUID } = await import('node:crypto');
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const shopId = randomUUID();
  const recipeId = randomUUID();
  const inventoryId = randomUUID();
  try {
    await connection.begin(async (tx) => {
      await tx`INSERT INTO shops (id, name, slug, country_code)
        VALUES (${shopId}, 'Repeated recipe ingredients', ${shopId}, 'ES')`;
      await tx`INSERT INTO recipes (id, shop_id, name) VALUES (${recipeId}, ${shopId}, 'Bread')`;
      await tx`INSERT INTO inventory_items (
        id, shop_id, name, raw_material_name, unit, base_unit, base_unit_amount, base_unit_cost
      ) VALUES (${inventoryId}, ${shopId}, 'Flour', 'flour', 'g', 'g', 1000, 0.01)`;
      await tx`INSERT INTO recipe_ingredients (
        shop_id, recipe_id, inventory_item_id, extracted_name, raw_material_name, quantity, raw_src_unit
      ) VALUES
        (${shopId}, ${recipeId}, ${inventoryId}, 'Flour', 'flour', 100, 'g'),
        (${shopId}, ${recipeId}, ${inventoryId}, 'Flour', 'flour', 2, 'kg'),
        (${shopId}, ${recipeId}, NULL, 'Unknown', 'unknown', 1, 'cup'),
        (${shopId}, ${recipeId}, NULL, 'Unknown', 'unknown', 3, 'g')`;
      const lines =
        await tx`SELECT inventory_item_id, quantity, raw_src_unit FROM recipe_ingredients
        WHERE recipe_id = ${recipeId} ORDER BY quantity`;
      assert.deepEqual(Array.from(lines), [
        { inventory_item_id: null, quantity: '1.000', raw_src_unit: 'cup' },
        {
          inventory_item_id: inventoryId,
          quantity: '2.000',
          raw_src_unit: 'kg',
        },
        { inventory_item_id: null, quantity: '3.000', raw_src_unit: 'g' },
        {
          inventory_item_id: inventoryId,
          quantity: '100.000',
          raw_src_unit: 'g',
        },
      ]);
      await tx`DELETE FROM recipe_ingredients WHERE recipe_id = ${recipeId}`;
      await tx`DELETE FROM shops WHERE id = ${shopId}`;
    });
  } finally {
    await connection.end();
  }
});
