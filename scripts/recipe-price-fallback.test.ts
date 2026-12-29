import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import type { Database } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import { recipeIngredients } from '../src/db/schema/index.js';
import { assertCatalogLinks } from '../src/lib/catalogLinks.js';
import { prepareManualProduct } from '../src/lib/manualProduct.js';
import { recipeIngredientUnitCost } from '../src/lib/recipeCostQuery.js';
import {
  normalizePriceName,
  persistRecipeFallbackPrices,
  prepareRecipeFallbackPrices,
  saveScrapyPrice,
  selectFallbackProduct,
} from '../src/lib/recipePriceFallback.js';
import type { ProductSearch } from '../src/lib/supermarket/scrapy-api.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { RecipePersistence } from '../src/modules/recipes/recipe.persistence.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { FakeDb } from './support/fakeDb.js';
import { priceResult } from './support/priceResult.js';
import { recipeRow } from './support/recipeFixture.js';
import { requireTestValue } from './support/requireTestValue.js';
import { testDatabase } from './support/testDatabase.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const product = priceResult({ unitQty: 'l', quantity: '1', bIsWeighted: '0' });
const line = {
  id: 'line-1',
  extractedName: ' Milk ',
  rawMaterialName: ' Milk ',
  inventoryItemId: null,
  generalPriceId: null,
};

test('manual prices belong to their shop and the same SKU retains separate prices by country', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const material = 'country-scoped milk';
  const price = {
    rawName: 'Milk',
    sku: '01234',
    rawMaterialName: material,
    rawSrcUnit: 'l',
    srcUnit: 'l',
    baseUnit: 'ml' as const,
    baseUnitAmount: '1000.000',
    baseUnitCost: '0.010000',
  };
  try {
    await assert.rejects(
      connection`INSERT INTO general_prices(raw_name, raw_material_name, sku)
        VALUES ('Unscoped milk', 'Milk', '01234')`,
      { code: '23514' },
    );
    await assert.rejects(
      database.transaction(async (tx) => {
        const [shop, otherShop] = await tx
          .insert(schema.shops)
          .values([
            {
              name: 'Country test',
              slug: 'country-price-test',
              countryCode: 'IL',
            },
            { name: 'Other shop', slug: 'other-price-test', countryCode: 'IL' },
          ])
          .returning();
        assert.ok(shop && otherShop);
        const persistence = new RecipePersistence(tx);
        const manual = await persistence.manualProduct(
          shop.id,
          prepareManualProduct({
            name: 'Manual milk',
            rawMaterialName: 'Milk',
            price: 9,
            packageSize: 1,
            packageUnit: 'l',
            quantity: 0.5,
            rawSrcUnit: 'l',
          }),
        );
        const israel = await saveScrapyPrice(tx, 'IL', price);
        const spain = await saveScrapyPrice(tx, 'ES', {
          ...price,
          baseUnitCost: '0.020000',
        });
        const updatedSpain = await saveScrapyPrice(tx, 'ES', {
          ...price,
          baseUnitCost: '0.030000',
        });
        assert.equal(updatedSpain, spain);
        assert.notEqual(israel, spain);

        const offers = (await tx.select().from(schema.generalPrices)).filter(
          (row) => row.rawMaterialName === material,
        );
        assert.deepEqual(
          Object.fromEntries(
            offers.map((row) => [row.countryCode, row.baseUnitCost]),
          ),
          { IL: '0.010000', ES: '0.030000' },
        );
        await assertCatalogLinks(tx, shop.id, {
          ingredients: [
            { generalPriceId: israel },
            { generalPriceId: manual.id },
          ],
        });
        await assertCatalogLinks(tx, otherShop.id, {
          ingredients: [{ generalPriceId: israel }],
        });
        await assert.rejects(
          assertCatalogLinks(tx, shop.id, {
            ingredients: [{ generalPriceId: spain }],
          }),
          { statusCode: 403 },
        );
        await assert.rejects(
          assertCatalogLinks(tx, otherShop.id, {
            ingredients: [{ generalPriceId: manual.id }],
          }),
          { statusCode: 403 },
        );

        const [recipe] = await tx
          .insert(schema.recipes)
          .values({ shopId: shop.id, name: 'Milk recipe' })
          .returning();
        assert.ok(recipe);
        await persistence.editRecipe(shop.id, recipe.id, {}, [
          {
            extractedName: 'Manual milk',
            rawMaterialName: 'Milk',
            quantity: 0.5,
            rawSrcUnit: 'l',
            generalPriceId: manual.id,
            baseUnit: 'ml',
            baseUnitAmount: 500,
          },
        ]);
        const costing = await costRecipe(shop.id, recipe, '0', '0', tx);
        assert.equal(costing.ingredientsCost, 4.5);
        assert.equal(costing.costComplete, true);

        await tx
          .update(schema.recipeIngredients)
          .set({ generalPriceId: spain })
          .where(eq(schema.recipeIngredients.recipeId, recipe.id));
        const scopedCosting = await costRecipe(shop.id, recipe, '0', '0', tx);
        assert.equal(scopedCosting.ingredientsCost, 0);
        assert.equal(scopedCosting.costComplete, false);
        tx.rollback();
      }),
      /Rollback/,
    );
  } finally {
    await connection.end();
  }
});

async function saveFallbackPrices(db: Database, search: ProductSearch) {
  const ingredients = await db.select().from(recipeIngredients);
  const prepared = await prepareRecipeFallbackPrices(ingredients, search);
  return db.transaction((tx) =>
    persistRecipeFallbackPrices(tx, 'IL', prepared),
  );
}

test('fallback selects the highest score without name or price ranking filters', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [[line]],
    'insert:generalPrices': [[{ id: 'price-1' }]],
  });
  const queries: string[] = [];
  const savedIds = await saveFallbackPrices(testDatabase(db), (query) =>
    asyncTestResult(() => {
      queries.push(query);
      return [
        { ...product, itemPrice: '7' },
        product,
        { ...product, itemName: 'Chocolate milk', score: 9000, itemPrice: '2' },
      ];
    }),
  );
  assert.deepEqual(queries, ['Milk']);
  const saved = z
    .record(z.string(), z.unknown())
    .parse(db.onlyCallTo('insert', 'generalPrices').values);
  assert.equal(saved.baseUnitCost, '0.002000');
  assert.equal(saved.baseUnitAmount, '1000.000');
  assert.equal(saved.rawName, 'Chocolate milk');
  assert.equal(saved.sku, '123');
  assert.equal(saved.countryCode, 'IL');
  assert.equal(saved.rawMaterialName, 'milk');
  assert.equal(savedIds.get('milk'), 'price-1');
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('fallback skips existing links, empty names and empty ingredient lists', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [
      [
        { ...line, inventoryItemId: 'inv-1' },
        { ...line, generalPriceId: 'price-1' },
        { ...line, extractedName: ' ', rawMaterialName: ' ' },
      ],
    ],
  });
  let searches = 0;
  const search: ProductSearch = () => {
    searches++;
    return Promise.resolve([]);
  };
  await saveFallbackPrices(testDatabase(db), search);
  const empty = await prepareRecipeFallbackPrices([], search);
  assert.equal(empty.size, 0);
  assert.equal(searches, 0);
  assert.equal(db.callsTo('insert', 'generalPrices').length, 0);
});

test('missing, invalid and failed catalog searches leave lines unlinked', async () => {
  for (const search of [
    () => Promise.resolve([]),
    () => asyncTestResult(() => [{ ...product, itemPrice: 'NaN' }]),
    () => asyncTestResult(() => [{ ...product, itemPrice: '-1' }]),
    () =>
      asyncTestResult(() => {
        throw new Error('catalog unavailable');
      }),
  ]) {
    const db = new FakeDb({ 'select:recipeIngredients': [[line]] });
    const savedIds = await saveFallbackPrices(testDatabase(db), search);
    assert.equal(savedIds.size, 0);
    assert.equal(db.callsTo('insert', 'generalPrices').length, 0);
  }
});

test('name normalization handles Hebrew quotes and repeated spaces', () => {
  assert.equal(normalizePriceName('  קג״ חלב  טרי '), 'קג חלב טרי');
});

test('mixed inventory and fallback prices count as fully costed without claiming fallback stock', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [
      [
        {
          inventoryItemId: 'inv-1',
          generalPriceId: null,
          extractedName: 'Flour',
          quantity: '2',
          baseUnitAmount: '2',
          baseUnit: 'g',
          rawSrcUnit: 'g',
          averageUnitCost: '4',
          currentQuantity: '10',
          inventoryUnit: 'g',
          inventoryBaseUnit: 'g',
        },
        {
          inventoryItemId: null,
          generalPriceId: 'price-1',
          extractedName: 'Milk',
          quantity: '3',
          baseUnitAmount: '3',
          rawSrcUnit: 'unit',
          averageUnitCost: '6',
          currentQuantity: null,
        },
      ],
    ],
  });
  const recipe = recipeRow({
    id: 'recipe-1',
    prepTimeMinutes: 0,
    yieldQuantity: '2',
    targetMarginPct: '30',
  });
  const costing = await costRecipe(
    'shop-1',
    recipe,
    '30',
    '0',
    testDatabase(db),
  );
  assert.equal(costing.ingredientsCost, 26);
  assert.equal(costing.linkedCount, 2);
  assert.equal(costing.totalCount, 2);
  assert.equal(costing.ingredients.at(1)?.linked, true);
  assert.equal(costing.ingredients.at(1)?.generalPriceId, 'price-1');
  assert.equal(costing.ingredients.at(1)?.lineCost, 18);
  assert.equal(costing.inStock, true);
  assert.notEqual(costing.retailPrice, '0.0000');
  assert.deepEqual(db.onlyCallTo('select', 'recipeIngredients').joins, [
    'innerJoin',
    'leftJoin',
    'leftJoin',
  ]);
});

test('stock checks sum resolved amounts per inventory item and normalize inventory units', async () => {
  const flour = {
    inventoryItemId: 'inv-flour',
    extractedName: 'Flour',
    quantity: '2',
    baseUnitAmount: '240.000',
    baseUnit: 'g',
    rawSrcUnit: 'cups',
    averageUnitCost: '0.01',
    inventoryBaseUnit: 'g',
  };
  const recipe = {
    id: 'recipe-1',
    prepTimeMinutes: 0,
    yieldQuantity: '1',
    targetMarginPct: null,
  };
  for (const [lines, inventoryUnit, currentQuantity, inStock] of [
    [1, 'g', '200', false],
    [1, 'g', '500', true],
    [1, 'kg', '0.200', false],
    [1, 'kg', '0.500', true],
    [2, 'g', '300', false],
    [2, 'g', '500', true],
  ] as const) {
    const db = new FakeDb({
      'select:recipeIngredients': [
        [
          ...Array.from({ length: lines }, () => ({
            ...flour,
            inventoryUnit,
            currentQuantity,
          })),
        ],
      ],
    });
    const costing = await costRecipe(
      'shop-1',
      recipe,
      '30',
      '0',
      testDatabase(db),
    );
    assert.equal(
      costing.inStock,
      inStock,
      `${lines} flour line(s) with ${currentQuantity} ${inventoryUnit}`,
    );
    assert.equal(costing.ingredients.at(0)?.quantity, 2);
    assert.equal(costing.ingredients.at(0)?.rawSrcUnit, 'cups');
  }
});

test('preserved links with unresolved base conversion cannot count as valid zero-cost matches', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [
      [
        {
          inventoryItemId: null,
          generalPriceId: 'price-unresolved',
          extractedName: 'Milk',
          quantity: '1',
          rawSrcUnit: 'cup',
          baseUnitAmount: null,
          averageUnitCost: null,
          currentQuantity: null,
        },
      ],
    ],
  });
  const recipe = recipeRow({
    id: 'recipe-1',
    prepTimeMinutes: 0,
    yieldQuantity: '1',
    targetMarginPct: '30',
  });
  const costing = await costRecipe(
    'shop-1',
    recipe,
    '30',
    '0',
    testDatabase(db),
  );
  assert.equal(costing.linkedCount, 0);
  assert.equal(costing.ingredients.at(0)?.linked, false);
  assert.equal(costing.ingredients.at(0)?.generalPriceId, 'price-unresolved');
  assert.equal(costing.retailPrice, null);
  assert.equal(costing.unitCost, null);
  assert.equal(costing.ingredients.at(0)?.lineCost, null);
  assert.equal(costing.inStock, true);
});

test('ties are stable across result order and low scores remain eligible', async () => {
  const a = { ...product, itemCode: '001', score: 1 };
  const b = { ...product, itemCode: '002', score: 1 };
  for (const results of [
    [b, a],
    [a, b],
  ]) {
    assert.equal(selectFallbackProduct(results), a);
    const prepared = await prepareRecipeFallbackPrices([line], () =>
      Promise.resolve(results),
    );
    assert.equal(prepared.get('milk')?.sku, '001');
  }
});

test('invalid highest-ranked product remains unresolved instead of picking the runner-up', async () => {
  for (const invalid of [
    { quantity: '' },
    { itemPrice: '' },
    { unitQty: 'bag' },
    { itemCode: '' },
  ]) {
    const prepared = await prepareRecipeFallbackPrices([line], () =>
      asyncTestResult(() => [product, { ...product, ...invalid, score: 9999 }]),
    );
    assert.equal(prepared.get('milk'), null);
  }
});

test('repeated material names share one search, upsert and saved ID in a short transaction', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [
      [line, { ...line, id: 'line-2', rawMaterialName: 'milk' }],
    ],
    'insert:generalPrices': [[{ id: 'price-1' }]],
  });
  let searches = 0;
  const savedIds = await saveFallbackPrices(testDatabase(db), () =>
    asyncTestResult(() => {
      assert.equal(db.transactionCount, 0);
      searches++;
      return [product];
    }),
  );
  assert.equal(searches, 1);
  assert.equal(db.onlyCallTo('insert', 'generalPrices').inTransaction, true);
  assert.deepEqual([...savedIds], [['milk', 'price-1']]);
});

test('catalog search keeps invalid-price winners available for explicit unresolved handling', async () => {
  const { createScrapySearch } = await import(
    '../src/lib/supermarket/scrapy-api.js'
  );
  const search = createScrapySearch({
    baseUrl: 'http://localhost:3000',
    apiKey: 'synthetic-scrapy-key',
    country: 'IL',
    fetch: () =>
      asyncTestResult(() =>
        Response.json([
          { ...product, itemName: 'Milk', itemPrice: '', score: 9500 },
          { ...product, itemCode: '456', itemName: 'Milk fresh', score: 5000 },
        ]),
      ),
  });
  const matches = await prepareRecipeFallbackPrices([line], search);
  assert.equal(matches.get('milk'), null);
});

test('recipe APIs use converted line cost, labor and yield, including valid free ingredients', async () => {
  const db = new FakeDb({
    'select:recipeIngredients': [
      [
        {
          inventoryItemId: 'inv-1',
          generalPriceId: null,
          extractedName: 'Flour',
          quantity: '0.2',
          baseUnitAmount: '200',
          baseUnit: 'g',
          rawSrcUnit: 'kg',
          averageUnitCost: '0.01',
          currentQuantity: '10',
        },
        {
          inventoryItemId: null,
          generalPriceId: 'price-free',
          extractedName: 'Water',
          quantity: '250',
          baseUnitAmount: '250',
          baseUnit: 'ml',
          rawSrcUnit: 'ml',
          averageUnitCost: '0',
          currentQuantity: null,
        },
      ],
    ],
  });
  const recipe = recipeRow({
    id: 'recipe-1',
    prepTimeMinutes: 30,
    yieldQuantity: '4',
    targetMarginPct: '30',
  });
  const costing = await costRecipe(
    'shop-1',
    recipe,
    '30',
    '20',
    testDatabase(db),
  );
  assert.equal(costing.costComplete, true);
  assert.equal(costing.ingredients.at(0)?.lineCost, 2);
  assert.equal(costing.ingredients.at(1)?.lineCost, 0);
  assert.equal(costing.ingredients.at(1)?.linked, true);
  assert.equal(costing.batchCost, 12);
  assert.equal(costing.unitCost, 3);
  assert.equal(costing.retailPrice, 3.9);
});

test('shared price query requires matching canonical units and uses only base prices', () => {
  const { sql } = new PgDialect().sqlToQuery(recipeIngredientUnitCost);
  assert.match(
    sql,
    /"recipe_ingredients"\."base_unit" in \('g', 'ml', 'each'\)/,
  );
  assert.match(
    sql,
    /"recipe_ingredients"\."base_unit" = "inventory_items"\."base_unit"/,
  );
  assert.match(
    sql,
    /"recipe_ingredients"\."base_unit" = "general_prices"\."base_unit"/,
  );
  assert.match(sql, /"inventory_items"\."base_unit_average_cost"/);
  assert.match(sql, /"general_prices"\."base_unit_cost"/);
  assert.doesNotMatch(sql, /"average_unit_cost"|"price_ils"/);
});
