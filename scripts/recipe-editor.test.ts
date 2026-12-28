import assert from 'node:assert/strict';
import test from 'node:test';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { prepareBarcodePrice } from '../src/lib/recipeBarcodePrice.js';
import { resolveEditedIngredients } from '../src/lib/recipeEdits.js';
import { searchProductForCountry } from '../src/lib/supermarket/product-search.js';
import type { ProductSearch } from '../src/lib/supermarket/scrapy-api.js';
import type { ShopRole } from '../src/modules/identity/contracts.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { RecipePersistence } from '../src/modules/recipes/recipe.persistence.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { buildCatalogApp, SHOP_ID } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';
import { priceResult } from './support/priceResult.js';
import { recipeRow } from './support/recipeFixture.js';
import { requireTestValue } from './support/requireTestValue.js';
import { testDatabase } from './support/testDatabase.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';
import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const ID = '66666666-6666-6666-6666-666666666666';
const PRICE_ID = '77777777-7777-7777-7777-777777777777';
const INVENTORY_ID = '88888888-8888-8888-8888-888888888888';
const BARCODE = '7290000000001';
const ingredient = {
  extractedName: 'Original recipe milk',
  rawMaterialName: 'Milk',
  quantity: 0.25,
  rawSrcUnit: 'l',
};
const product = priceResult({
  itemCode: BARCODE,
  itemName: 'Original supermarket milk',
  unitQty: 'l',
  quantity: '1',
  itemPrice: '6',
});

test('zero-padded GTIN-14 resolves its exact EAN-13 catalog equivalent', async () => {
  const scanned = '07290000453897';
  const canonical = '7290000453897';
  const queries: string[] = [];
  const result = await prepareBarcodePrice(
    { ...ingredient, barcode: scanned },
    (query) =>
      asyncTestResult(() => {
        queries.push(query);
        return query === scanned
          ? []
          : [
              { ...product, itemCode: `${canonical}9`, score: 99999 },
              { ...product, itemCode: canonical },
            ];
      }),
  );
  assert.deepEqual(queries, [scanned, canonical]);
  assert.equal(result.price.sku, canonical);
  assert.equal(result.price.baseUnitCost, '0.006000');
});

test('an original exact GTIN-14 match wins without canonical fallback', async () => {
  const scanned = '07290000453897';
  const queries: string[] = [];
  const result = await prepareBarcodePrice(
    { ...ingredient, barcode: scanned },
    (query) =>
      asyncTestResult(() => {
        queries.push(query);
        return [
          { ...product, itemCode: scanned },
          { ...product, itemCode: scanned.slice(1), score: 99999 },
        ];
      }),
  );
  assert.deepEqual(queries, [scanned]);
  assert.equal(result.price.sku, scanned);
});

test('GTIN fallback rejects substring matches and different digits without stripping other prefixes', async () => {
  for (const [barcode, foundCode, expectedQueries] of [
    ['07290000453897', '72900004538979', ['07290000453897', '7290000453897']],
    ['07290000453897', '7290000453898', ['07290000453897', '7290000453897']],
    ['17290000453897', '7290000453897', ['17290000453897']],
  ] as const) {
    const queries: string[] = [];
    await assert.rejects(
      prepareBarcodePrice({ ...ingredient, barcode }, (query) =>
        asyncTestResult(() => {
          queries.push(query);
          return [{ ...product, itemCode: foundCode }];
        }),
      ),
      { statusCode: 404 },
    );
    assert.deepEqual(queries, expectedQueries);
  }
});

const barcodePrice = z.object({
  id: z.string(),
  rawName: z.string(),
  rawMaterialName: z.string(),
  baseUnit: z.string(),
  baseUnitAmount: z.string(),
  baseUnitCost: z.string(),
});

async function harness(
  responses: Record<string, unknown[]> = {},
  search: ProductSearch | null = () => Promise.resolve([product]),
  role: ShopRole = 'owner',
  countryCode = 'ES',
) {
  const app = await buildCatalogApp(
    role,
    search ? () => search : searchProductForCountry,
    countryCode,
  );
  const db = new FakeDb(responses);
  app.use({ db, deleteObject: () => Promise.resolve(undefined) });
  return { ...app, db };
}

test('barcode pricing stores product identity and normalized price without changing the saved recipe', async () => {
  const h = await harness(
    {
      'select:recipes': [[{ id: ID }]],
      'insert:generalPrices': [[{ id: PRICE_ID }]],
    },
    (query) =>
      asyncTestResult(() => {
        assert.equal(query, BARCODE);
        return [{ ...product, itemCode: `${BARCODE}9`, score: 99999 }, product];
      }),
  );
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/barcode-price`,
      payload: { barcode: BARCODE, ...ingredient },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(readTestResponseField(response.json(), 'price'), {
      id: PRICE_ID,
      rawName: product.itemName,
      sku: BARCODE,
      rawMaterialName: 'original supermarket milk',
      rawSrcUnit: 'l',
      srcUnit: 'l',
      quantity: 1,
      baseUnit: 'ml',
      baseUnitAmount: '1000.000',
      baseUnitCost: '0.006000',
    });
    assert.deepEqual(h.db.callSequence(), [
      'select:recipes',
      'insert:generalPrices',
    ]);
    assert.equal(h.db.transactionCount, 0);
  } finally {
    await h.close();
  }
});

test('barcode pricing rejects missing exact matches and invalid products without writes', async () => {
  const cases = [
    {
      products: [{ ...product, itemCode: `${BARCODE}9` }],
      unit: 'l',
      status: 404,
    },
    { products: [{ ...product, quantity: '' }], unit: 'l', status: 400 },
    { products: [{ ...product, itemPrice: '-1' }], unit: 'l', status: 400 },
  ];
  for (const entry of cases) {
    const h = await harness({ 'select:recipes': [[{ id: ID }]] }, () =>
      asyncTestResult(() => entry.products),
    );
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${ID}/barcode-price`,
        payload: { ...ingredient, barcode: BARCODE, rawSrcUnit: entry.unit },
      });
      assert.equal(response.statusCode, entry.status, response.body);
      assert.equal(h.db.callsTo('insert', 'generalPrices').length, 0);
    } finally {
      await h.close();
    }
  }
});

test('barcode pricing retries an empty padded SKU in the same authenticated market', async (t) => {
  const padded = `0${BARCODE}`;
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) =>
    asyncTestResult(() => {
      requests.push(url);
      assert.equal(
        new Headers(init.headers).get('authorization'),
        'Bearer synthetic-scrapy-key',
      );
      return Response.json(
        url.searchParams.get('q') === BARCODE
          ? [{ ...product, countryCode: 'ES' }]
          : [],
      );
    }),
  );
  const h = await harness(
    {
      'select:recipes': [[{ id: ID }]],
      'insert:generalPrices': [[{ id: PRICE_ID }]],
    },
    null,
  );
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/barcode-price`,
      payload: { barcode: padded, ...ingredient },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(
      readTestResponseField(response.json(), 'price', 'sku'),
      BARCODE,
    );
    assert.deepEqual(
      requests.map((url) => Object.fromEntries(url.searchParams)),
      [
        { country: 'ES', queryType: 'sku', q: padded },
        { country: 'ES', queryType: 'sku', q: BARCODE },
      ],
    );
  } finally {
    await h.close();
  }
});

test('barcode API unavailability returns 503 without retrying a padded SKU', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', () =>
    asyncTestResult(() =>
      Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 }),
    ),
  );
  const h = await harness({ 'select:recipes': [[{ id: ID }]] }, null);
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/barcode-price`,
      payload: { barcode: `0${BARCODE}`, ...ingredient },
    });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(
      readTestResponseField(response.json(), 'error', 'code'),
      'SUPERMARKET_UNAVAILABLE',
    );
    assert.equal(mock.mock.callCount(), 1);
    assert.equal(h.db.callsTo('insert', 'generalPrices').length, 0);
  } finally {
    await h.close();
  }
});

test('scanned product normalization ignores the previous ingredient identity and incompatible or unresolved units', async () => {
  for (const unit of ['kg', 'pack', 'unknown']) {
    const h = await harness(
      {
        'select:recipes': [[{ id: ID }]],
        'insert:generalPrices': [[{ id: PRICE_ID }]],
      },
      () => Promise.resolve([product]),
    );
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${ID}/barcode-price`,
        payload: {
          barcode: BARCODE,
          rawMaterialName: 'Unrelated flour',
          quantity: 2,
          rawSrcUnit: unit,
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      const price = barcodePrice.parse(
        readTestResponseField(response.json(), 'price'),
      );
      assert.equal(price.rawName, product.itemName);
      assert.equal(price.rawMaterialName, 'original supermarket milk');
      assert.equal(price.baseUnit, 'ml');
      assert.equal(price.baseUnitAmount, '1000.000');
      assert.equal(price.baseUnitCost, '0.006000');
      assert.equal(price.id, PRICE_ID);
      assert.deepEqual(h.db.onlyCallTo('insert', 'generalPrices').values, {
        countryCode: 'ES',
        rawName: price.rawName,
        rawMaterialName: price.rawMaterialName,
        sku: BARCODE,
        rawSrcUnit: 'l',
        srcUnit: 'l',
        baseUnit: 'ml',
        baseUnitAmount: '1000.000',
        baseUnitCost: '0.006000',
      });
      assert.deepEqual(h.db.callSequence(), [
        'select:recipes',
        'insert:generalPrices',
      ]);
    } finally {
      await h.close();
    }
  }
});

test('barcode pricing checks recipe ownership and mutation role before search or writes', async () => {
  for (const role of ['owner', 'member'] satisfies ShopRole[]) {
    const h = await harness(
      {},
      () =>
        asyncTestResult(() => {
          assert.fail('Must not search');
        }),
      role,
    );
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${ID}/barcode-price`,
        payload: { barcode: BARCODE, ...ingredient },
      });
      assert.equal(response.statusCode, role === 'member' ? 403 : 404);
      assert.equal(h.db.callsTo('insert', 'generalPrices').length, 0);
    } finally {
      await h.close();
    }
  }
});

test('recipe edits atomically persist metadata and original ingredient fields with fresh converted quantities', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'update:recipes': [[recipeRow({ id: ID, name: 'Edited recipe' })]],
    'select:generalPrices': [[{ id: PRICE_ID }]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        name: 'Edited recipe',
        ingredients: [
          {
            ...ingredient,
            generalPriceId: PRICE_ID,
            baseUnit: 'g',
            baseUnitAmount: 999,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(h.db.transactionCount, 2);
    assert.equal(h.db.onlyCallTo('update', 'recipes').inTransaction, true);
    assert.equal(
      h.db.onlyCallTo('delete', 'recipeIngredients').inTransaction,
      true,
    );
    const insert = h.db.onlyCallTo('insert', 'recipeIngredients');
    assert.equal(insert.inTransaction, true);
    assert.deepEqual(insert.values, [
      {
        ...ingredient,
        shopId: SHOP_ID,
        recipeId: ID,
        generalPriceId: PRICE_ID,
        inventoryItemId: null,
        quantity: '0.250',
        baseUnit: 'ml',
        baseUnitAmount: '250.000',
      },
    ]);
  } finally {
    await h.close();
  }
});

test('recipe edits require a canonical material name before writing', async () => {
  const h = await buildCatalogApp();
  const db = new FakeDb();
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const missingName = { ...ingredient, rawMaterialName: undefined };
    for (const line of [
      missingName,
      { ...ingredient, rawMaterialName: '  ' },
    ]) {
      const response = await h.app.inject({
        method: 'PATCH',
        url: `/api/v1/recipes/${ID}`,
        headers: versionedMutationHeaders(),
        payload: { ingredients: [line] },
      });
      assert.equal(response.statusCode, 400, response.body);
    }
    assert.equal(db.callsTo('update', 'recipes').length, 0);
    assert.equal(db.callsTo('insert', 'recipeIngredients').length, 0);
  } finally {
    await h.close();
  }
});

test('recipe edits retain unresolved units rather than trusting stale base values', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'update:recipes': [[recipeRow({ id: ID })]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            ...ingredient,
            rawSrcUnit: 'pack',
            baseUnit: 'ml',
            baseUnitAmount: 1000,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const [saved] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.ok(saved);
    assert.equal(saved.baseUnit, null);
    assert.equal(saved.baseUnitAmount, null);
    assert.equal(saved.rawSrcUnit, 'pack');
  } finally {
    await h.close();
  }
});

test('recipe edits reject another shop inventory before changing metadata or ingredients', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'select:inventoryItems': [[]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        name: 'Must not save',
        ingredients: [{ ...ingredient, inventoryItemId: INVENTORY_ID }],
      },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(h.db.callsTo('update', 'recipes').length, 0);
    assert.equal(h.db.callsTo('delete', 'recipeIngredients').length, 0);
  } finally {
    await h.close();
  }
});

test('metadata-only recipe edits preserve saved ingredients', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'update:recipes': [[recipeRow({ id: ID })]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: { prepTimeMinutes: 30 },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(h.db.onlyCallTo('update', 'recipes').set?.prepTimeMinutes, 30);
    assert.equal(h.db.callsTo('delete', 'recipeIngredients').length, 0);
    assert.equal(h.db.callsTo('insert', 'recipeIngredients').length, 0);
  } finally {
    await h.close();
  }
});

test('recipe ingredient save failure stays inside the metadata transaction', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'update:recipes': [[recipeRow({ id: ID })]],
  });
  h.db.failOn(
    'insert',
    'recipeIngredients',
    new Error('Ingredient write failed'),
  );
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: { name: 'Edited recipe', ingredients: [ingredient] },
    });
    assert.equal(response.statusCode, 500);
    assert.equal(h.db.transactionCount, 2);
    assert.ok(h.db.calls.every((call) => call.inTransaction));
  } finally {
    await h.close();
  }
});

test('scanned package pricing costs only the recipe amount and feeds recipe totals', async () => {
  const h = await harness({
    'select:recipes': [[{ id: ID }], [{ id: ID }]],
    'insert:generalPrices': [[{ id: PRICE_ID }]],
    'select:generalPrices': [[{ id: PRICE_ID }]],
    'update:recipes': [[recipeRow({ id: ID })]],
  });
  try {
    const source = { ...ingredient, quantity: 250, rawSrcUnit: 'ml' };
    const scan = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/barcode-price`,
      payload: { ...source, barcode: BARCODE },
    });
    assert.equal(scan.statusCode, 200, scan.body);
    const price = barcodePrice.parse(
      readTestResponseField(scan.json(), 'price'),
    );
    const save = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            ...source,
            extractedName: price.rawName,
            rawMaterialName: price.rawMaterialName,
            generalPriceId: price.id,
          },
        ],
      },
    });
    assert.equal(save.statusCode, 200, save.body);
    const [saved] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.ok(saved);
    h.db.push('select', 'recipeIngredients', [
      {
        ...saved,
        id: 'line-1',
        retrievedName: price.rawName,
        averageUnitCost: price.baseUnitCost,
        currentQuantity: null,
      },
    ]);
    const recipe = recipeRow({
      id: ID,
      prepTimeMinutes: 0,
      yieldQuantity: '1',
      targetMarginPct: null,
    });
    const costing = await costRecipe(
      SHOP_ID,
      recipe,
      '30',
      '0',
      testDatabase(h.db),
    );
    assert.equal(costing.costComplete, true);
    assert.equal(costing.ingredients[0]?.extractedName, product.itemName);
    assert.equal(saved.rawMaterialName, price.rawMaterialName);
    assert.equal(costing.ingredients.at(0)?.quantity, 250);
    assert.equal(costing.ingredients.at(0)?.rawSrcUnit, 'ml');
    assert.equal(costing.ingredients.at(0)?.lineCost, 1.5);
    assert.equal(costing.ingredientsCost, 1.5);
    assert.equal(costing.batchCost, 1.5);
    assert.equal(costing.unitCost, 1.5);
    assert.equal(costing.retailPrice, 1.95);
  } finally {
    await h.close();
  }
});

test('resolveEditedIngredients preserves unchanged estimated conversions and provenance when payload omits baseUnitAmount', () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const saved = [
    {
      inventoryItemId: null,
      generalPriceId: PRICE_ID,
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: '2.000',
      rawSrcUnit: 'cups',
      baseUnit: 'g',
      baseUnitAmount: '10000000000000.001',
      conversionFactorId: factorId,
      conversionSource: 'gemini' as const,
      conversionMode: 'fresh_estimate' as const,
      appliedConversionFactor: '0.507210847549',
    },
  ];
  const resolved = resolveEditedIngredients(
    [
      {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        generalPriceId: PRICE_ID,
      },
    ],
    saved,
    {
      inventoryBaseUnits: new Map(),
      generalPriceBaseUnits: new Map([[PRICE_ID, 'g']]),
    },
  );
  assert.deepEqual(resolved, [
    {
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 2,
      rawSrcUnit: 'cups',
      generalPriceId: PRICE_ID,
      baseUnit: 'g',
      baseUnitAmount: '10000000000000.001',
      conversionFactorId: factorId,
      conversionSource: 'gemini',
      conversionMode: 'fresh_estimate',
      appliedConversionFactor: '0.507210847549',
    },
  ]);
});

test('resolveEditedIngredients preserves conversion when relinking to another product with the same baseUnit', () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const saved = [
    {
      inventoryItemId: null,
      generalPriceId: PRICE_ID,
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: '2.000',
      rawSrcUnit: 'cups',
      baseUnit: 'g',
      baseUnitAmount: '240.000',
      conversionFactorId: factorId,
      conversionSource: 'gemini' as const,
      conversionMode: 'cache_hit' as const,
      appliedConversionFactor: '0.507210847549',
    },
  ];
  const resolved = resolveEditedIngredients(
    [
      {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        inventoryItemId: INVENTORY_ID,
      },
    ],
    saved,
    {
      inventoryBaseUnits: new Map([[INVENTORY_ID, 'g']]),
      generalPriceBaseUnits: new Map(),
    },
  );
  assert.equal(resolved[0]?.baseUnit, 'g');
  assert.equal(resolved.at(0)?.baseUnitAmount, '240.000');
  assert.equal(resolved.at(0)?.conversionFactorId, factorId);
  assert.equal(resolved.at(0)?.conversionSource, 'gemini');
  assert.equal(resolved.at(0)?.conversionMode, 'cache_hit');
  assert.equal(resolved.at(0)?.appliedConversionFactor, '0.507210847549');
});

test('resolveEditedIngredients clears stale conversions when ingredient, measurement, or target baseUnit changes', () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const baseSaved = {
    inventoryItemId: null,
    generalPriceId: PRICE_ID,
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'all-purpose flour',
    quantity: '2.000',
    rawSrcUnit: 'cups',
    baseUnit: 'g',
    baseUnitAmount: '240.000',
    conversionFactorId: factorId,
    conversionSource: 'gemini' as const,
    conversionMode: 'fresh_estimate' as const,
    appliedConversionFactor: '0.507210847549',
  };
  const cases = [
    {
      name: 'quantity changed',
      submitted: {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 3,
        rawSrcUnit: 'cups',
        generalPriceId: PRICE_ID,
      },
      priceBaseUnit: 'g',
      expectedBaseUnit: 'ml',
      expectedAmount: 709.764,
    },
    {
      name: 'rawMaterialName changed',
      submitted: {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'almond flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        generalPriceId: PRICE_ID,
      },
      priceBaseUnit: 'g',
      expectedBaseUnit: 'ml',
      expectedAmount: 473.176,
    },
    {
      name: 'extractedName changed',
      submitted: {
        extractedName: '2 cups sifted flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        generalPriceId: PRICE_ID,
      },
      priceBaseUnit: 'g',
      expectedBaseUnit: 'ml',
      expectedAmount: 473.176,
    },
    {
      name: 'rawSrcUnit changed',
      submitted: {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'tbsp',
        generalPriceId: PRICE_ID,
      },
      priceBaseUnit: 'g',
      expectedBaseUnit: 'ml',
      expectedAmount: 29.5736,
    },
    {
      name: 'target product baseUnit changed',
      submitted: {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        generalPriceId: PRICE_ID,
      },
      priceBaseUnit: 'ml',
      expectedBaseUnit: 'ml',
      expectedAmount: 473.176,
    },
    {
      name: 'product unlinked',
      submitted: {
        extractedName: '2 cups all-purpose flour',
        rawMaterialName: 'all-purpose flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        generalPriceId: null,
      },
      priceBaseUnit: 'g',
      expectedBaseUnit: 'ml',
      expectedAmount: 473.176,
    },
  ];
  for (const entry of cases) {
    const [resolved] = resolveEditedIngredients(
      [entry.submitted],
      [baseSaved],
      {
        inventoryBaseUnits: new Map(),
        generalPriceBaseUnits: new Map([[PRICE_ID, entry.priceBaseUnit]]),
      },
    );
    assert.ok(resolved, entry.name);
    assert.equal(resolved.baseUnit, entry.expectedBaseUnit, entry.name);
    assert.equal(resolved.baseUnitAmount, entry.expectedAmount, entry.name);
    assert.equal(resolved.conversionFactorId, null, entry.name);
    assert.equal(resolved.conversionSource, null, entry.name);
    assert.equal(resolved.conversionMode, null, entry.name);
    assert.equal(resolved.appliedConversionFactor, null, entry.name);
  }
});

test('resolveEditedIngredients matches duplicate saved lines one-to-one without copying provenance to new lines', () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const saved = [
    {
      inventoryItemId: null,
      generalPriceId: PRICE_ID,
      extractedName: '1 cup flour',
      rawMaterialName: 'flour',
      quantity: '1.000',
      rawSrcUnit: 'cup',
      baseUnit: 'g',
      baseUnitAmount: '120.000',
      conversionFactorId: factorId,
      conversionSource: 'gemini' as const,
      conversionMode: 'cache_hit' as const,
      appliedConversionFactor: '0.507210847549',
    },
  ];
  const submitted = [
    {
      extractedName: '1 cup flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      generalPriceId: PRICE_ID,
    },
    {
      extractedName: '1 cup flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      generalPriceId: PRICE_ID,
    },
  ];
  const resolved = resolveEditedIngredients(submitted, saved, {
    inventoryBaseUnits: new Map(),
    generalPriceBaseUnits: new Map([[PRICE_ID, 'g']]),
  });
  assert.equal(resolved[0]?.baseUnit, 'g');
  assert.equal(resolved.at(0)?.baseUnitAmount, '120.000');
  assert.equal(resolved.at(0)?.conversionFactorId, factorId);
  assert.equal(resolved[1]?.baseUnit, 'ml');
  assert.equal(resolved.at(1)?.baseUnitAmount, 236.588);
  assert.equal(resolved.at(1)?.conversionFactorId, null);
  assert.equal(resolved.at(1)?.conversionSource, null);
  assert.equal(resolved.at(1)?.conversionMode, null);
  assert.equal(resolved.at(1)?.appliedConversionFactor, null);
});

test('POST /recipes/:id/verify preserves unchanged estimated line conversions and provenance when payload omits baseUnitAmount', async () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const savedLine = {
    inventoryItemId: null,
    generalPriceId: PRICE_ID,
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'all-purpose flour',
    quantity: '2.000',
    rawSrcUnit: 'cups',
    baseUnit: 'g',
    baseUnitAmount: '240.000',
    conversionFactorId: factorId,
    conversionSource: 'gemini',
    conversionMode: 'fresh_estimate',
    appliedConversionFactor: '0.507210847549',
  };
  const h = await harness({
    'select:recipes': [[{ id: ID, status: 'unverified', hasUpload: true }]],
    'select:generalPrices': [[{ id: PRICE_ID, baseUnit: 'g' }]],
    'select:recipeIngredients': [[savedLine]],
    'update:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
  });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: 2,
            rawSrcUnit: 'cups',
            generalPriceId: PRICE_ID,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const [saved] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.ok(saved);
    assert.deepEqual(saved, {
      shopId: SHOP_ID,
      recipeId: ID,
      inventoryItemId: null,
      generalPriceId: PRICE_ID,
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: '2.000',
      rawSrcUnit: 'cups',
      baseUnit: 'g',
      baseUnitAmount: '240.000',
      conversionFactorId: factorId,
      conversionSource: 'gemini',
      conversionMode: 'fresh_estimate',
      appliedConversionFactor: '0.507210847549',
    });
  } finally {
    await h.close();
  }
});

test('PATCH /recipes/:id preserves unchanged estimated lines when editing metadata and sibling lines', async () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const savedFlour = {
    inventoryItemId: null,
    generalPriceId: PRICE_ID,
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'all-purpose flour',
    quantity: '2.000',
    rawSrcUnit: 'cups',
    baseUnit: 'g',
    baseUnitAmount: '240.000',
    conversionFactorId: factorId,
    conversionSource: 'gemini',
    conversionMode: 'cache_hit',
    appliedConversionFactor: '0.507210847549',
  };
  const savedSugar = {
    inventoryItemId: INVENTORY_ID,
    generalPriceId: null,
    extractedName: '100 g sugar',
    rawMaterialName: 'sugar',
    quantity: '100.000',
    rawSrcUnit: 'g',
    baseUnit: 'g',
    baseUnitAmount: '100.000',
    conversionFactorId: null,
    conversionSource: null,
    conversionMode: null,
    appliedConversionFactor: null,
  };
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'select:generalPrices': [[{ id: PRICE_ID, baseUnit: 'g' }]],
    'select:inventoryItems': [[{ id: INVENTORY_ID, baseUnit: 'g' }]],
    'select:recipeIngredients': [[savedFlour, savedSugar]],
    'update:recipes': [[recipeRow({ id: ID, name: 'Updated cake' })]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        name: 'Updated cake',
        ingredients: [
          {
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: 2,
            rawSrcUnit: 'cups',
            generalPriceId: PRICE_ID,
          },
          {
            extractedName: '150 g sugar',
            rawMaterialName: 'sugar',
            quantity: 150,
            rawSrcUnit: 'g',
            inventoryItemId: INVENTORY_ID,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const saved = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.equal(saved.length, 2);
    assert.equal(saved[0]?.baseUnit, 'g');
    assert.equal(saved.at(0)?.baseUnitAmount, '240.000');
    assert.equal(saved.at(0)?.conversionFactorId, factorId);
    assert.equal(saved.at(0)?.conversionSource, 'gemini');
    assert.equal(saved.at(0)?.conversionMode, 'cache_hit');
    assert.equal(saved.at(0)?.appliedConversionFactor, '0.507210847549');
    assert.equal(saved[1]?.baseUnit, 'g');
    assert.equal(saved.at(1)?.baseUnitAmount, '150.000');
    assert.equal(saved.at(1)?.conversionFactorId, undefined);
  } finally {
    await h.close();
  }
});

test('PATCH /recipes/:id clears stale estimated conversion and provenance when relinked to a different baseUnit', async () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const savedFlour = {
    inventoryItemId: null,
    generalPriceId: PRICE_ID,
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'all-purpose flour',
    quantity: '2.000',
    rawSrcUnit: 'cups',
    baseUnit: 'g',
    baseUnitAmount: '240.000',
    conversionFactorId: factorId,
    conversionSource: 'gemini',
    conversionMode: 'fresh_estimate',
    appliedConversionFactor: '0.507210847549',
  };
  const h = await harness({
    'select:recipes': [[{ id: ID }]],
    'select:inventoryItems': [[{ id: INVENTORY_ID, baseUnit: 'ml' }]],
    'select:recipeIngredients': [[savedFlour]],
    'update:recipes': [[recipeRow({ id: ID })]],
  });
  try {
    const response = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/recipes/${ID}`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: 2,
            rawSrcUnit: 'cups',
            inventoryItemId: INVENTORY_ID,
            baseUnit: 'g',
            baseUnitAmount: 240,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const [saved] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.ok(saved);
    assert.equal(saved.baseUnit, 'ml');
    assert.equal(saved.baseUnitAmount, '473.176');
    assert.equal(saved.conversionFactorId, undefined);
    assert.equal(saved.conversionSource, undefined);
    assert.equal(saved.conversionMode, undefined);
    assert.equal(saved.appliedConversionFactor, undefined);
  } finally {
    await h.close();
  }
});

test('GET /recipes/:id preserves the existing public RecipeDetailDto without exposing server-side conversion provenance', async () => {
  const h = await harness({
    'select:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
    'select:recipeIngredients': [
      [
        {
          id: 'line-1',
          inventoryItemId: null,
          generalPriceId: PRICE_ID,
          extractedName: '2 cups all-purpose flour',
          rawSrcUnit: 'cups',
          rawMaterialName: 'all-purpose flour',
          baseUnit: 'g',
          baseUnitAmount: '240.000',
          quantity: '2.000',
          retrievedName: 'All-purpose flour 1kg',
          currentQuantity: null,
          averageUnitCost: '0.010000',
          conversionFactorId: '99999999-9999-4999-8999-999999999999',
          conversionSource: 'gemini',
          conversionMode: 'fresh_estimate',
          appliedConversionFactor: '0.507210847549',
        },
      ],
    ],
    'select:mediaUploads': [[]],
  });
  try {
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/v1/recipes/${ID}`,
    });
    assert.equal(response.statusCode, 200, response.body);
    const line = z
      .record(z.string(), z.unknown())
      .parse(
        readTestResponseField(
          response.json(),
          'recipe',
          'costing',
          'ingredients',
          0,
        ),
      );
    assert.deepEqual(Object.keys(line).sort(), [
      'averageUnitCost',
      'baseUnit',
      'baseUnitAmount',
      'currentQuantity',
      'extractedName',
      'generalPriceId',
      'id',
      'inventoryItemId',
      'lineCost',
      'linked',
      'quantity',
      'rawMaterialName',
      'rawSrcUnit',
      'retrievedName',
    ]);
    assert.equal(line.baseUnit, 'g');
    assert.equal(line.baseUnitAmount, '240.000');
    assert.equal(line.lineCost, 2.4);
    assert.equal(line.linked, true);
  } finally {
    await h.close();
  }
});

test('POST /recipes/:id/verify clears stale estimated conversion and provenance when a line is edited during verification', async () => {
  const factorId = '99999999-9999-4999-8999-999999999999';
  const savedLine = {
    inventoryItemId: null,
    generalPriceId: PRICE_ID,
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'all-purpose flour',
    quantity: '2.000',
    rawSrcUnit: 'cups',
    baseUnit: 'g',
    baseUnitAmount: '240.000',
    conversionFactorId: factorId,
    conversionSource: 'gemini',
    conversionMode: 'fresh_estimate',
    appliedConversionFactor: '0.507210847549',
  };
  const h = await harness({
    'select:recipes': [[{ id: ID, status: 'unverified', hasUpload: true }]],
    'select:generalPrices': [[{ id: PRICE_ID, baseUnit: 'g' }]],
    'select:recipeIngredients': [[savedLine]],
    'update:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
  });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: 3,
            rawSrcUnit: 'cups',
            generalPriceId: PRICE_ID,
            baseUnit: 'g',
            baseUnitAmount: 240,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const [saved] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.ok(saved);
    assert.equal(saved.baseUnit, 'ml');
    assert.equal(saved.baseUnitAmount, '709.764');
    assert.equal(saved.conversionFactorId, undefined);
    assert.equal(saved.conversionSource, undefined);
    assert.equal(saved.conversionMode, undefined);
    assert.equal(saved.appliedConversionFactor, undefined);
  } finally {
    await h.close();
  }
});

test('PostgreSQL recipe verify, edits, price updates, and factor soft-invalidation preserve or clear conversions accurately', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const database = drizzle(connection, { schema });
  try {
    await assert.rejects(
      database.transaction(async (tx) => {
        const [shop] = await tx
          .insert(schema.shops)
          .values({
            name: 'Conversion edit shop',
            slug: 'conversion-edit-shop',
            countryCode: 'IL',
          })
          .returning();
        assert.ok(shop);

        const [flourPrice, milkPrice, sugarPrice] = await tx
          .insert(schema.generalPrices)
          .values([
            {
              rawName: 'All-purpose flour 1kg',
              sku: '7290000100001',
              countryCode: 'IL',
              rawMaterialName: 'all-purpose flour',
              rawSrcUnit: 'kg',
              srcUnit: 'kg',
              baseUnit: 'g',
              baseUnitAmount: '1000.000',
              baseUnitCost: '0.010000',
            },
            {
              rawName: 'Liquid starter 1l',
              sku: '7290000100002',
              countryCode: 'IL',
              rawMaterialName: 'liquid starter',
              rawSrcUnit: 'l',
              srcUnit: 'l',
              baseUnit: 'ml',
              baseUnitAmount: '1000.000',
              baseUnitCost: '0.008000',
            },
            {
              rawName: 'White sugar 1kg',
              sku: '7290000100003',
              countryCode: 'IL',
              rawMaterialName: 'sugar',
              rawSrcUnit: 'kg',
              srcUnit: 'kg',
              baseUnit: 'g',
              baseUnitAmount: '1000.000',
              baseUnitCost: '0.005000',
            },
          ])
          .returning();
        assert.ok(flourPrice && milkPrice && sugarPrice);

        const [factor] = await tx
          .insert(schema.ingredientConversions)
          .values({
            countryCode: 'IL',
            canonicalIngredient: 'all_purpose_flour',
            preparation: 'standard',
            fromUnit: 'ml',
            toUnit: 'g',
            measurementConvention: 'us_standard',
            factor: '0.507210847549',
            source: 'gemini',
            modelVersion: 'gemini-2.5-flash',
          })
          .returning();
        assert.ok(factor);

        const [recipe] = await tx
          .insert(schema.recipes)
          .values({
            shopId: shop.id,
            name: 'Scanned cake',
            status: 'unverified',
          })
          .returning();
        assert.ok(recipe);

        await tx.insert(schema.recipeIngredients).values([
          {
            shopId: shop.id,
            recipeId: recipe.id,
            generalPriceId: flourPrice.id,
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: '2.000',
            rawSrcUnit: 'cups',
            baseUnit: 'g',
            baseUnitAmount: '240.000',
            conversionFactorId: factor.id,
            conversionSource: 'gemini',
            conversionMode: 'fresh_estimate',
            appliedConversionFactor: '0.507210847549',
          },
          {
            shopId: shop.id,
            recipeId: recipe.id,
            generalPriceId: sugarPrice.id,
            extractedName: '100 g sugar',
            rawMaterialName: 'sugar',
            quantity: '100.000',
            rawSrcUnit: 'g',
            baseUnit: 'g',
            baseUnitAmount: '100.000',
          },
        ]);

        const persistence = new RecipePersistence(tx);
        const readLines = () =>
          tx
            .select()
            .from(schema.recipeIngredients)
            .where(eq(schema.recipeIngredients.recipeId, recipe.id))
            .orderBy(asc(schema.recipeIngredients.id));

        // 1. Verify recipe with payload omitting baseUnitAmount preserves estimated conversion & provenance.
        await persistence.verifyRecipe(shop.id, recipe.id, {
          ingredients: [
            {
              extractedName: '2 cups all-purpose flour',
              rawMaterialName: 'all-purpose flour',
              quantity: 2,
              rawSrcUnit: 'cups',
              generalPriceId: flourPrice.id,
            },
            {
              extractedName: '100 g sugar',
              rawMaterialName: 'sugar',
              quantity: 100,
              rawSrcUnit: 'g',
              generalPriceId: sugarPrice.id,
            },
          ],
        });

        const afterVerify = await readLines();
        const verifiedFlour = afterVerify.find(
          (line) => line.rawMaterialName === 'all-purpose flour',
        );
        assert.ok(verifiedFlour);
        assert.equal(verifiedFlour.baseUnit, 'g');
        assert.equal(verifiedFlour.baseUnitAmount, '240.000');
        assert.equal(verifiedFlour.conversionFactorId, factor.id);
        assert.equal(verifiedFlour.conversionSource, 'gemini');
        assert.equal(verifiedFlour.conversionMode, 'fresh_estimate');
        assert.equal(verifiedFlour.appliedConversionFactor, '0.507210847549');

        const initialCosting = await costRecipe(shop.id, recipe, '0', '0', tx);
        const initialFlourCost = initialCosting.ingredients.find(
          (line) => line.rawMaterialName === 'all-purpose flour',
        );
        assert.ok(initialFlourCost);
        assert.equal(initialFlourCost.lineCost, 2.4);
        assert.equal(initialFlourCost.linked, true);

        // 2. Compatible same-unit price update recalculates lineCost on read from saved baseUnitAmount.
        await tx
          .update(schema.generalPrices)
          .set({ baseUnitCost: '0.015000' })
          .where(eq(schema.generalPrices.id, flourPrice.id));

        const repricedCosting = await costRecipe(shop.id, recipe, '0', '0', tx);
        const repricedFlourCost = repricedCosting.ingredients.find(
          (line) => line.rawMaterialName === 'all-purpose flour',
        );
        assert.ok(repricedFlourCost);
        assert.equal(repricedFlourCost.baseUnitAmount, '240.000');
        assert.equal(repricedFlourCost.lineCost, 3.6);

        // 3. Soft-invalidating the cached factor leaves saved recipe baseUnitAmount and costs untouched.
        await tx
          .update(schema.ingredientConversions)
          .set({ status: 'invalidated', updatedAt: new Date() })
          .where(eq(schema.ingredientConversions.id, factor.id));

        const afterInvalidation = await costRecipe(
          shop.id,
          recipe,
          '0',
          '0',
          tx,
        );
        const invalidatedFlourCost = afterInvalidation.ingredients.find(
          (line) => line.rawMaterialName === 'all-purpose flour',
        );
        assert.ok(invalidatedFlourCost);
        assert.equal(invalidatedFlourCost.baseUnitAmount, '240.000');
        assert.equal(invalidatedFlourCost.lineCost, 3.6);
        assert.equal(invalidatedFlourCost.linked, true);

        // 4. Editing metadata and sibling line preserves unchanged estimated line and provenance.
        await persistence.editRecipe(
          shop.id,
          recipe.id,
          { name: 'Edited cake' },
          [
            {
              extractedName: '2 cups all-purpose flour',
              rawMaterialName: 'all-purpose flour',
              quantity: 2,
              rawSrcUnit: 'cups',
              generalPriceId: flourPrice.id,
            },
            {
              extractedName: '150 g sugar',
              rawMaterialName: 'sugar',
              quantity: 150,
              rawSrcUnit: 'g',
              generalPriceId: sugarPrice.id,
            },
          ],
        );

        const afterSiblingEdit = await readLines();
        const editedFlour = afterSiblingEdit.find(
          (line) => line.rawMaterialName === 'all-purpose flour',
        );
        const editedSugar = afterSiblingEdit.find(
          (line) => line.rawMaterialName === 'sugar',
        );
        assert.ok(editedFlour && editedSugar);
        assert.equal(editedFlour.baseUnit, 'g');
        assert.equal(editedFlour.baseUnitAmount, '240.000');
        assert.equal(editedFlour.conversionFactorId, factor.id);
        assert.equal(editedFlour.conversionSource, 'gemini');
        assert.equal(editedSugar.baseUnitAmount, '150.000');
        assert.equal(editedSugar.conversionFactorId, null);

        // 5. Relinking to a product with a different baseUnit clears stale grams and provenance.
        await persistence.editRecipe(shop.id, recipe.id, {}, [
          {
            extractedName: '2 cups all-purpose flour',
            rawMaterialName: 'all-purpose flour',
            quantity: 2,
            rawSrcUnit: 'cups',
            generalPriceId: milkPrice.id,
          },
        ]);

        const afterRelink = await readLines();
        assert.equal(afterRelink[0]?.baseUnit, 'ml');
        assert.equal(afterRelink.at(0)?.baseUnitAmount, '473.176');
        assert.equal(afterRelink.at(0)?.conversionFactorId, null);
        assert.equal(afterRelink.at(0)?.conversionSource, null);
        assert.equal(afterRelink.at(0)?.conversionMode, null);
        assert.equal(afterRelink.at(0)?.appliedConversionFactor, null);

        tx.rollback();
      }),
      /Rollback/,
    );
  } finally {
    await connection.end();
  }
});
