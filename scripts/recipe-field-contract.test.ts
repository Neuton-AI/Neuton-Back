import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { parseRecipeExtraction, RECIPE_SCHEMA } from '../src/lib/gemini.js';
import { generalPrices, recipeIngredients } from '../src/db/schema/catalog.js';
import { getTableConfig } from 'drizzle-orm/pg-core';

test('recipe extraction schema is valid JSON and preserves ordered steps and renamed fields', () => {
  const schema = JSON.parse(RECIPE_SCHEMA);
  assert.ok(schema.properties.steps);
  const fields = schema.properties.ingredients.items.properties;
  for (const field of ['extractedName', 'rawMaterialName', 'quantity', 'rawSrcUnit']) {
    assert.ok(fields[field]);
  }
  assert.equal(fields.rawName, undefined);
  assert.equal(schema.properties.instructions, undefined);
  const recipe = parseRecipeExtraction({
    name: 'Bread', steps: [{ stepNumber: 1, instruction: 'Mix 1.5 kg flour.' }, { stepNumber: 2, instruction: '<b>Bake</b>' }],
    ingredients: [{ extractedName: '2 cups flour', rawMaterialName: 'flour', rawSrcUnit: 'cups', quantity: '2' }],
  });
  assert.deepEqual(recipe.steps, [{ stepNumber: 1, instruction: 'Mix 1.5 kg flour.' }, { stepNumber: 2, instruction: 'Bake' }]);
  assert.deepEqual(recipe.ingredients[0], { extractedName: '2 cups flour', rawMaterialName: 'flour', rawSrcUnit: 'cups', quantity: 2, baseUnit: null, baseUnitAmount: null });
  assert.deepEqual(parseRecipeExtraction({}).steps, []);
});

test('general prices expose only the agreed columns and receipt-compatible decimals', () => {
  const columns = getTableConfig(generalPrices).columns;
  assert.deepEqual(columns.map((column) => column.name).sort(), [
    'id', 'created_at', 'raw_name', 'sku', 'country_code', 'manual_shop_id', 'raw_material_name', 'raw_src_unit', 'src_unit', 'base_unit', 'base_unit_amount', 'base_unit_cost',
  ].sort());
  assert.equal(generalPrices.countryCode.notNull, false);
  assert.equal(generalPrices.baseUnitAmount.getSQLType(), 'numeric(24, 3)');
  assert.equal(recipeIngredients.baseUnitAmount.getSQLType(), 'numeric(24, 3)');
  assert.equal(generalPrices.baseUnitCost.getSQLType(), 'numeric(18, 6)');
  assert.equal(generalPrices.baseUnitCost.notNull, false);
});

test('the clean recipe schema stores ordered steps, exact amounts and price links', { skip: skipWithoutDisposableDatabase }, async () => {
  const connection = postgres(testDatabaseUrl!, { max: 1 });
  const shopId = randomUUID();
  try {
    await connection.begin(async (tx) => {
      await tx`INSERT INTO shops (id, name, slug, country_code) VALUES (${shopId}, 'Recipe fields', ${shopId}, 'ES')`;
      const steps = [
        { stepNumber: 1, instruction: 'Mix 1.5 kg flour.' },
        { stepNumber: 2, instruction: 'Bake.' },
      ];
      const [recipe] = await tx`INSERT INTO recipes (shop_id, name, steps)
        VALUES (${shopId}, 'Bread', ${tx.json(steps)}) RETURNING id, steps`;
      assert.deepEqual(recipe?.steps, steps);
      const [price] = await tx`INSERT INTO general_prices (
        manual_shop_id, raw_name, raw_material_name, base_unit, base_unit_amount, base_unit_cost
      ) VALUES (${shopId}, 'Flour', 'flour', 'g', 500.125, 0.012345)
      RETURNING id, base_unit_amount, base_unit_cost`;
      assert.equal(price?.base_unit_amount, '500.125');
      assert.equal(price?.base_unit_cost, '0.012345');
      const [ingredient] = await tx`INSERT INTO recipe_ingredients (
        shop_id, recipe_id, extracted_name, raw_material_name, raw_src_unit, quantity, base_unit, base_unit_amount, general_price_id
      ) VALUES (${shopId}, ${recipe!.id}, 'two kg flour', 'flour', 'kg', 2, 'g', 2000.125, ${price!.id})
      RETURNING id, base_unit_amount, general_price_id`;
      assert.equal(ingredient?.base_unit_amount, '2000.125');
      assert.equal(ingredient?.general_price_id, price!.id);

      await tx`DELETE FROM general_prices WHERE id = ${price!.id}`;
      const [remaining] = await tx`SELECT extracted_name, general_price_id FROM recipe_ingredients
        WHERE id = ${ingredient!.id}`;
      assert.deepEqual(remaining, { extracted_name: 'two kg flour', general_price_id: null });
      await tx`DELETE FROM shops WHERE id = ${shopId}`;
    });
  } finally {
    await connection.end();
  }
});
