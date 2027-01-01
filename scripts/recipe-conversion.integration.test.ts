import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import { getDatabaseErrorCode } from '../src/lib/dbErrors.js';
import { parseRecipeExtraction } from '../src/lib/gemini.js';
import { workerLogger } from '../src/lib/logger/index.js';
import type { MediaJobData } from '../src/lib/queue.js';
import {
  DocumentProcessingService,
  recordTerminalFailure,
  type WorkerDeps,
} from '../src/modules/processing/processing.service.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { RecipePersistence } from '../src/modules/recipes/recipe.persistence.js';
import { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import { actorFor } from './support/nestOrdersApp.js';
import { priceResult } from './support/priceResult.js';
import { buildSyncApplication } from './support/syncApp.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const {
  ingredientConversions,
  ingredientConversionDiscrepancies,
  inventoryItems,
  recipeIngredients,
} = schema;
const skip = skipWithoutDisposableDatabase;
type Shop = typeof schema.shops.$inferSelect;
type Offer = ReturnType<typeof priceResult>;
type Ingredient = Record<string, unknown>;

async function createShop(t: TestContext, countryCode = 'IL') {
  const slug = randomUUID();
  const [shop] = await db
    .insert(schema.shops)
    .values({
      slug,
      name: slug,
      countryCode,
      targetProfitMargin: '50',
      hourlyLaborCost: '0',
    })
    .returning();
  assert.ok(shop);
  t.after(async () => {
    await db.delete(schema.shops).where(eq(schema.shops.id, shop.id));
  });
  return shop;
}

function line(
  rawMaterialName: string,
  quantity: number,
  rawSrcUnit: string,
  fields: Ingredient = {},
) {
  return {
    rawMaterialName,
    quantity,
    rawSrcUnit,
    extractedName: `${quantity} ${rawSrcUnit} ${rawMaterialName}`,
    ...fields,
  };
}

function flour(quantity: number, unit: string, fields: Ingredient = {}) {
  return line('All-purpose flour', quantity, unit, {
    canonicalIngredient: 'all_purpose_flour',
    ...fields,
  });
}

function offer(
  itemName: string,
  itemPrice = '10',
  unitQty = 'kg',
  itemCode = randomUUID(),
) {
  return priceResult({ itemName, itemPrice, unitQty, itemCode, quantity: '1' });
}

async function createScan(
  shop: Shop,
  ingredients: Ingredient[],
  options: {
    offers?: Record<string, Offer[]>;
    modelVersion?: string;
    beforeExtraction?: () => Promise<void>;
  } = {},
) {
  const name = randomUUID();
  const [recipe] = await db
    .insert(schema.recipes)
    .values({ shopId: shop.id, name })
    .returning();
  assert.ok(recipe);
  const [upload] = await db
    .insert(schema.mediaUploads)
    .values({
      shopId: shop.id,
      kind: 'recipe',
      recipeId: recipe.id,
      queuedAt: new Date(),
      sources: [
        {
          sourceId: randomUUID(),
          storagePath: `${shop.id}/recipes/${name}.jpg`,
          contentType: 'image/jpeg',
          originalFilename: null,
          byteSize: 4,
        },
      ],
    })
    .returning();
  assert.ok(upload);
  const [hold] = await db
    .insert(schema.documentUsage)
    .values({
      shopId: shop.id,
      kind: 'recipe',
      documentId: upload.id,
      leaseUntil: new Date(Date.now() + 120_000),
    })
    .returning();
  assert.ok(hold);
  const data: MediaJobData = {
    shopId: shop.id,
    kind: 'recipe',
    uploadId: upload.id,
    uploadedBy: null,
    quotaLeaseToken: hold.leaseToken,
  };
  const searches: string[] = [];
  let extractions = 0;
  const deps: WorkerDeps = {
    db,
    getObjectBytes: () =>
      Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    extractReceipt: () => {
      assert.fail('expected a recipe scan');
    },
    extractRecipe: async () => {
      extractions++;
      await options.beforeExtraction?.();
      return {
        ...parseRecipeExtraction({
          name,
          yieldQuantity: 1,
          yieldUnit: 'batch',
          ingredients,
        }),
        modelVersion: options.modelVersion ?? 'gemini-original',
      };
    },
    searchProductForCountry: (countryCode) => (name) => {
      assert.equal(countryCode, shop.countryCode);
      searches.push(name);
      return Promise.resolve(options.offers?.[name] ?? []);
    },
  };
  return {
    recipe,
    data,
    deps,
    searches,
    extractions: () => extractions,
    run: () =>
      new DocumentProcessingService(deps).run(data, {
        updateProgress: () => Promise.resolve(),
      }),
    read: () =>
      db
        .select()
        .from(recipeIngredients)
        .where(eq(recipeIngredients.recipeId, recipe.id)),
    cost: () => costRecipe(shop.id, recipe, '50', '0', db),
  };
}

async function addFlourStock(shop: Shop) {
  const [stock] = await db
    .insert(inventoryItems)
    .values({
      shopId: shop.id,
      name: 'Brand A All-purpose flour',
      rawMaterialName: 'All-purpose flour',
      unit: 'g',
      baseUnit: 'g',
      baseUnitCost: '0.01',
      baseUnitAverageCost: '0.01',
      currentQuantity: '200',
      baseUnitAmount: '200',
    })
    .returning();
  assert.ok(stock);
  return stock;
}

async function factor(id: string) {
  const [row] = await db
    .select()
    .from(ingredientConversions)
    .where(eq(ingredientConversions.id, id));
  assert.ok(row);
  return row;
}

function history(id: string) {
  return db
    .select()
    .from(ingredientConversionDiscrepancies)
    .where(eq(ingredientConversionDiscrepancies.factorId, id));
}

test('fresh stock and supermarket scans preserve the original measure and share the factor across brands only within their market', {
  skip,
}, async (t) => {
  const [ilA, ilB, us] = await Promise.all([
    createShop(t),
    createShop(t),
    createShop(t, 'US'),
  ]);
  const stock = await addFlourStock(ilA);
  const stocked = await createScan(ilA, [
    flour(2, 'cups', { estimatedEquivalents: { g: 240 } }),
  ]);
  await stocked.run();
  const usOffer = offer('US Brand All-purpose flour');
  const usOffers = { offers: { 'All-purpose flour': [usOffer] } };
  const usMiss = await createScan(us, [flour(2, 'cups')], usOffers);
  await usMiss.run();
  assert.equal((await usMiss.cost()).ingredients[0]?.linked, false);
  const market = await createScan(
    us,
    [flour(2, 'cups', { estimatedEquivalents: { g: 240 } })],
    usOffers,
  );
  await market.run();
  const [ilLine] = await stocked.read();
  const [usLine] = await market.read();
  assert.ok(ilLine?.conversionFactorId && usLine?.conversionFactorId);
  assert.equal(ilLine.inventoryItemId, stock.id);
  assert.ok(usLine.generalPriceId);
  assert.notEqual(ilLine.conversionFactorId, usLine.conversionFactorId);
  assert.equal((await factor(ilLine.conversionFactorId)).countryCode, 'IL');
  assert.equal((await factor(usLine.conversionFactorId)).countryCode, 'US');
  for (const [saved, scanned] of [
    [ilLine, stocked],
    [usLine, market],
  ] as const) {
    assert.deepEqual(
      [
        saved.quantity,
        saved.rawSrcUnit,
        saved.baseUnitAmount,
        saved.conversionMode,
      ],
      ['2.000', 'cups', '240.000', 'fresh_estimate'],
    );
    const cost = await scanned.cost();
    assert.deepEqual(
      [
        cost.ingredients[0]?.lineCost,
        cost.ingredients[0]?.linked,
        cost.retailPrice,
      ],
      [2.4, true, 3.6],
    );
    assert.ok(saved.conversionFactorId);
    const row = await factor(saved.conversionFactorId);
    assert.equal(row.measurementConvention, 'us_customary_ml');
    assert.equal(row.factor, (240 / 473.176).toFixed(12));
  }

  const repeat = await createScan(
    ilA,
    ['cup', 'tbsp', 'tsp'].map((unit) => flour(1, unit)),
  );
  await repeat.run();
  const { ingredients } = await repeat.cost();
  assert.deepEqual(
    Object.fromEntries(
      ingredients.map((row) => [
        row.rawSrcUnit,
        [row.baseUnitAmount, row.lineCost],
      ]),
    ),
    {
      cup: ['120.000', 1.2],
      tbsp: ['7.500', 0.075],
      tsp: ['2.500', 0.025],
    },
  );
  assert.ok(
    (await repeat.read()).every(
      (row) => row.conversionFactorId === ilLine.conversionFactorId,
    ),
  );

  const hebrewName = 'קמח רב תכליתי';
  const otherBrand = offer('Brand B All-purpose flour', '15');
  assert.notEqual(otherBrand.itemCode, usOffer.itemCode);
  const acrossShops = await createScan(
    ilB,
    [line(hebrewName, 1, 'כוס', { canonicalIngredient: 'all_purpose_flour' })],
    { offers: { [hebrewName]: [otherBrand] } },
  );
  await acrossShops.run();
  const [shared] = await acrossShops.read();
  assert.ok(shared);
  assert.equal(shared.conversionFactorId, ilLine.conversionFactorId);
  assert.equal(shared.shopId, ilB.id);
  assert.equal(shared.inventoryItemId, null);
  assert.notEqual(shared.generalPriceId, usLine.generalPriceId);
  assert.equal((await acrossShops.cost()).ingredients[0]?.lineCost, 1.8);
  const recipes = new RecipePersistence(db);
  await assert.rejects(
    recipes.editRecipe(ilB.id, stocked.recipe.id, { name: 'Foreign edit' }),
    { statusCode: 404 },
  );

  const cachedBatch = await createScan(ilA, [flour(2, 'cups')]);
  await cachedBatch.run();
  for (const scan of [stocked, cachedBatch]) {
    await recipes.verifyRecipe(ilA.id, scan.recipe.id, {
      ingredients: [
        {
          extractedName: '2 cups All-purpose flour',
          rawMaterialName: 'All-purpose flour',
          quantity: 2,
          rawSrcUnit: 'cups',
          inventoryItemId: stock.id,
        },
      ],
    });
    const [verified] = await scan.read();
    assert.ok(verified);
    assert.equal(verified.conversionFactorId, ilLine.conversionFactorId);
    assert.equal(verified.baseUnitAmount, '240.000');
  }
  assert.equal((await stocked.cost()).inStock, false);
  await db
    .update(inventoryItems)
    .set({ currentQuantity: '500', baseUnitAmount: '500' })
    .where(eq(inventoryItems.id, stock.id));
  assert.equal((await stocked.cost()).inStock, true);
  const userId = randomUUID();
  await db
    .insert(schema.users)
    .values({ id: userId, email: `${userId}@example.test` });
  const app = await buildSyncApplication(
    db,
    { ...actorFor().shop, ...ilA },
    userId,
  );
  t.after(async () => {
    await app.close();
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': ilA.id,
  };
  const orderResponseSchema = z.object({
    order: z.object({
      id: z.string(),
      totalCost: z.string(),
      totalAmount: z.string(),
      status: z.string(),
    }),
  });
  const snapshotResponseSchema = z.object({ syncVersion: z.number() });
  for (const scan of [stocked, cachedBatch]) {
    const order = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers,
      payload: {
        customerName: 'Test customer',
        destinationAddress: 'Test address',
        orderDate: '2026-12-01T10:00:00Z',
        deliveryDate: '2026-12-01',
        deliveryFee: '0.00',
        items: [
          { recipeId: scan.recipe.id, quantity: 2, expectedUnitPrice: '3.60' },
        ],
      },
    });
    assert.equal(order.statusCode, 201, order.body);
    const { id, totalCost, totalAmount } = orderResponseSchema.parse(
      order.json(),
    ).order;
    assert.deepEqual([totalCost, totalAmount], ['4.80', '7.20']);
    const [saved] = await db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, id));
    assert.equal(saved?.profitSnapshot, '2.40');
    if (scan === cachedBatch) {
      const url = `/api/v1/orders/${id}`;
      const snapshot = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'x-sync-snapshot': 'true' },
      });
      assert.equal(snapshot.statusCode, 200, snapshot.body);
      const { syncVersion } = snapshotResponseSchema.parse(snapshot.json());
      const delivered = await app.inject({
        method: 'POST',
        url: `${url}/verify`,
        headers: {
          ...headers,
          'x-sync-id': randomUUID(),
          'x-sync-version': String(syncVersion + 100),
          'x-sync-base-version': String(syncVersion),
        },
      });
      assert.equal(delivered.statusCode, 200, delivered.body);
      assert.equal(
        orderResponseSchema.parse(delivered.json()).order.status,
        'delivered',
      );
      const [after] = await db
        .select()
        .from(inventoryItems)
        .where(eq(inventoryItems.id, stock.id));
      assert.equal(after?.currentQuantity, '20.000');
      await db
        .update(ingredientConversions)
        .set({ status: 'invalidated' })
        .where(eq(ingredientConversions.id, ilLine.conversionFactorId));
      const [completed] = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, id));
      assert.deepEqual(completed, { ...saved, status: 'delivered' });
      const [unchanged] = await cachedBatch.read();
      assert.deepEqual(
        [unchanged?.quantity, unchanged?.rawSrcUnit, unchanged?.baseUnitAmount],
        ['2.000', 'cups', '240.000'],
      );
      const [remaining] = await db
        .select()
        .from(inventoryItems)
        .where(eq(inventoryItems.id, stock.id));
      assert.equal(remaining?.currentQuantity, '20.000');
    }
  }
});

test('racing scans converge on one factor and preserve private observation history on redelivery and invalidation', {
  skip,
  timeout: 30_000,
}, async (t) => {
  const a = await createShop(t);
  const b = await createShop(t);
  const canonicalIngredient = `teff_${randomUUID().replaceAll('-', '_')}`;
  let arrived = 0;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const beforeExtraction = async () => {
    arrived++;
    if (arrived === 2) release();
    await ready;
  };
  const scan = (
    shop: Shop,
    grams: number | undefined,
    modelVersion: string,
    race = false,
  ) =>
    createScan(
      shop,
      [
        line('Teff', 1, 'cup', {
          canonicalIngredient,
          estimatedEquivalents: { g: grams },
        }),
      ],
      {
        modelVersion,
        offers: { Teff: [offer('Teff')] },
        ...(race ? { beforeExtraction } : {}),
      },
    );
  const [first, second] = await Promise.all([
    scan(a, 120, 'first', true),
    scan(b, 200, 'second', true),
  ]);
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'info', (event: Record<string, unknown>) => {
    events.push(event);
  });
  await Promise.all([first.run(), second.run()]);
  const [left] = await first.read();
  const [right] = await second.read();
  assert.ok(left?.conversionFactorId && right);
  assert.deepEqual([left.shopId, right.shopId], [a.id, b.id]);
  assert.notEqual(left.generalPriceId, right.generalPriceId);
  assert.equal(right.conversionFactorId, left.conversionFactorId);
  assert.equal(right.baseUnitAmount, left.baseUnitAmount);
  assert.deepEqual([left.conversionMode, right.conversionMode].sort(), [
    'cache_hit',
    'fresh_estimate',
  ]);
  const keyRows = () =>
    db
      .select()
      .from(ingredientConversions)
      .where(
        and(
          eq(ingredientConversions.countryCode, 'IL'),
          eq(ingredientConversions.canonicalIngredient, canonicalIngredient),
        ),
      );
  assert.equal((await keyRows()).length, 1);
  const id = left.conversionFactorId;
  const [firstObservation] = await history(id);
  assert.ok(firstObservation);
  assert.equal(
    firstObservation.freshModelVersion,
    left.conversionMode === 'cache_hit' ? 'first' : 'second',
  );
  const discrepancy = events.filter(({ outcome }) => outcome === 'discrepancy');
  assert.equal(discrepancy.length, 1);
  const [firstDiscrepancy] = discrepancy;
  assert.ok(firstDiscrepancy);
  assert.deepEqual(Object.keys(firstDiscrepancy).sort(), [
    'cachedFactor',
    'differencePct',
    'event',
    'factorId',
    'freshFactor',
    'freshModelVersion',
    'fromUnit',
    'outcome',
    'toUnit',
    'tolerancePct',
  ]);
  await Promise.all([first.run(), second.run()]);
  assert.equal((await history(id)).length, 1);
  assert.equal((await factor(id)).discrepancyCount, 1);
  assert.equal(first.extractions(), 1);
  assert.equal(second.extractions(), 1);
  await db
    .update(ingredientConversions)
    .set({ status: 'invalidated' })
    .where(eq(ingredientConversions.id, id));
  const miss = await scan(b, undefined, 'later');
  await miss.run();
  assert.equal((await miss.cost()).ingredients[0]?.linked, false);
  const replacement = await scan(b, 120, 'replacement');
  await replacement.run();
  const [saved] = await replacement.read();
  assert.ok(saved);
  assert.equal(saved.conversionMode, 'fresh_estimate');
  assert.notEqual(saved.conversionFactorId, id);
  assert.equal(
    (await keyRows()).filter((row) => row.status === 'active').length,
    1,
  );
  assert.deepEqual(await history(id), [firstObservation]);
  assert.deepEqual(await first.read(), [left]);
});

test('15% is inclusive, model upgrades retain the cached amount, and worker failures roll back', {
  skip,
}, async (t) => {
  const shop = await createShop(t);
  const canonicalIngredient = `millet_${randomUUID().replaceAll('-', '_')}`;
  const newIngredient = `vanilla_${randomUUID().replaceAll('-', '_')}`;
  const milletOffer = offer('Millet');
  const millet = (grams: number | undefined) =>
    line('Millet', 1, 'cup', {
      canonicalIngredient,
      estimatedEquivalents: { g: grams },
    });
  const scan = (
    ingredients: Ingredient[],
    modelVersion: string,
    beforeExtraction?: () => Promise<void>,
  ) =>
    createScan(shop, ingredients, {
      modelVersion,
      offers: {
        Millet: [milletOffer],
        Salt: [offer('Salt')],
        Vanilla: [offer('Vanilla')],
      },
      beforeExtraction,
    });
  const initial = await scan([millet(120)], 'old-model');
  await initial.run();
  const [reference] = await initial.read();
  assert.ok(reference?.conversionFactorId);
  const id = reference.conversionFactorId;
  await db
    .update(ingredientConversions)
    .set({ createdAt: new Date('2000-01-01T00:00:00Z') })
    .where(eq(ingredientConversions.id, id));
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'info', (event: Record<string, unknown>) => {
    events.push(event);
  });
  for (const estimate of [138, 200, undefined, 0]) {
    const later = await scan([millet(estimate)], 'upgraded-model');
    await later.run();
    assert.equal((await later.cost()).ingredients[0]?.lineCost, 1.2);
    assert.equal((await later.read())[0]?.conversionFactorId, id);
  }
  const retained = await factor(id);
  assert.deepEqual(
    [
      retained.confirmationCount,
      retained.discrepancyCount,
      retained.modelVersion,
    ],
    [1, 1, 'old-model'],
  );
  const [observation] = await history(id);
  assert.ok(observation);
  assert.deepEqual(
    [
      observation.differencePct,
      observation.tolerancePct,
      observation.freshModelVersion,
    ],
    ['66.6667', '15.0000', 'upgraded-model'],
  );
  assert.deepEqual(
    events.map(({ outcome }) => outcome),
    ['hit', 'hit', 'discrepancy', 'hit', 'hit'],
  );

  events.length = 0;
  const invalidWrite = await scan(
    [
      millet(200),
      line('Vanilla', 1, 'cup', {
        canonicalIngredient: newIngredient,
        estimatedEquivalents: { g: 180 },
      }),
      line('Salt', 1, 'g'),
    ],
    'uncommitted-model',
  );
  const extractInvalidWrite = invalidWrite.deps.extractRecipe;
  invalidWrite.deps.extractRecipe = async (...args) => {
    const extracted = await extractInvalidWrite(...args);
    if (!extracted) return null;
    return {
      ...extracted,
      ingredients: extracted.ingredients.map((ingredient) =>
        ingredient.rawMaterialName === 'Salt'
          ? { ...ingredient, quantity: 1e24 }
          : ingredient,
      ),
    };
  };
  await assert.rejects(
    invalidWrite.run(),
    (error: unknown) => getDatabaseErrorCode(error) === '22003',
  );
  const unchanged = await factor(id);
  assert.deepEqual(
    [unchanged.confirmationCount, unchanged.discrepancyCount],
    [1, 1],
  );
  assert.deepEqual(await history(id), [observation]);
  assert.deepEqual(
    await db
      .select()
      .from(ingredientConversions)
      .where(eq(ingredientConversions.canonicalIngredient, newIngredient)),
    [],
  );
  assert.deepEqual(await invalidWrite.read(), []);
  assert.deepEqual(events, []);

  await db
    .update(ingredientConversions)
    .set({ confirmationCount: 2147483647 })
    .where(eq(ingredientConversions.id, id));
  const cacheError = await scan([millet(120)], 'cache-counter-overflow');
  await assert.rejects(
    cacheError.run(),
    (error: unknown) => getDatabaseErrorCode(error) === '22003',
  );
  assert.deepEqual(await cacheError.read(), []);
  assert.equal((await factor(id)).confirmationCount, 2147483647);
  assert.deepEqual(events, []);

  const failure = new Error('Gemini models exhausted');
  const failed = await scan([millet(120)], 'unavailable', () =>
    Promise.reject(failure),
  );
  await assert.rejects(failed.run(), failure);
  await recordTerminalFailure(failed.deps, failed.data, failure);
  const [failedRow] = await db
    .select()
    .from(schema.recipes)
    .where(eq(schema.recipes.id, failed.recipe.id));
  assert.equal(failedRow?.status, 'failed');
  assert.ok(failedRow.errorMessage);
  assert.deepEqual(await failed.read(), []);
});

test('only evidence for the matched identity and measurement-time form can populate the cache', {
  skip,
}, async (t) => {
  const shop = await createShop(t, 'GB');
  const allPurpose = offer('All-purpose wheat flour');
  const options = {
    offers: { Flour: [allPurpose], 'Generic flour': [offer('Generic flour')] },
  };
  const sifted = (fields: Ingredient = {}) =>
    line('Flour', 1, 'cup', {
      canonicalIngredient: 'flour',
      preparation: 'sifted',
      estimatedEquivalents: { g: 110 },
      ...fields,
    });
  const ambiguous = await createScan(
    shop,
    [
      sifted({ estimateAssumedIngredient: 'flour' }),
      line('Generic flour', 1, 'cup', {
        canonicalIngredient: 'flour',
        estimatedEquivalents: { g: 110 },
      }),
    ],
    options,
  );
  await ambiguous.run();
  assert.equal((await ambiguous.cost()).linkedCount, 0);
  const explicit = await createScan(
    shop,
    [
      sifted({
        estimateAssumedIngredient: 'all_purpose_flour',
        estimateAssumedPreparation: 'sifted',
      }),
    ],
    options,
  );
  await explicit.run();
  const [populated] = await explicit.read();
  assert.ok(populated?.conversionFactorId);
  const id = populated.conversionFactorId;
  const siftedFactor = await factor(id);
  assert.deepEqual(
    [siftedFactor.canonicalIngredient, siftedFactor.preparation],
    ['all_purpose_flour', 'sifted'],
  );
  const reuse = await createScan(
    shop,
    [
      sifted({
        estimateAssumedIngredient: 'flour',
        estimatedEquivalents: { g: 300 },
      }),
      sifted({
        preparation: 'sifted_afterward',
        extractedName: 'Flour, sift afterward',
        estimatedEquivalents: undefined,
      }),
      line('Almond flour', 1, 'cup', { canonicalIngredient: 'almond_flour' }),
      line('Whole wheat flour', 1, 'cup', {
        canonicalIngredient: 'whole_wheat_flour',
      }),
      line('Almond flour', 30, 'g', {
        canonicalIngredient: 'almond_flour',
        rawMaterialName: 'Ground almonds',
      }),
    ],
    {
      offers: {
        ...options.offers,
        'Almond flour': [offer('Almond flour')],
        'Whole wheat flour': [offer('Whole wheat flour')],
        'Ground almonds': [
          { ...offer('Wheat flour'), score: 20 },
          { ...offer('Almond flour'), score: 10 },
        ],
      },
    },
  );
  await reuse.run();
  const reused = await reuse.read();
  assert.equal(reused.filter((row) => row.baseUnitAmount === null).length, 4);
  assert.equal(
    reused.find((row) => row.conversionFactorId)?.conversionFactorId,
    id,
  );
  assert.equal(
    reused.find((row) => row.rawMaterialName === 'Ground almonds')
      ?.generalPriceId,
    null,
  );
  assert.deepEqual(await factor(id), siftedFactor);
  assert.deepEqual(await history(id), []);

  const measured = (quantity: number, unit: string, fields: Ingredient) =>
    line('Almonds', quantity, unit, {
      canonicalIngredient: 'almonds',
      ...fields,
    });
  const almondsOffer = { offers: { Almonds: [offer('Almonds')] } };
  const chopped = await createScan(
    shop,
    [
      measured(1, 'cup', {
        preparation: 'chopped',
        estimatedEquivalents: { g: 150 },
      }),
    ],
    almondsOffer,
  );
  await chopped.run();
  const [choppedLine] = await chopped.read();
  assert.ok(choppedLine?.conversionFactorId);
  const afterward = await createScan(
    shop,
    [measured(1, 'cup', { preparation: 'chopped_afterward' })],
    almondsOffer,
  );
  await afterward.run();
  assert.equal((await afterward.cost()).linkedCount, 0);
});

test('piece sizes, reverse estimates and compatible units resolve independently of invalid siblings', {
  skip,
}, async (t) => {
  const shop = await createShop(t);
  const onion = (quantity: number, fields: Ingredient) =>
    line('Onion', quantity, 'each', {
      canonicalIngredient: 'yellow_onion',
      ...fields,
    });
  const garlic = (descriptor?: string) =>
    line('Garlic', 1, 'each', {
      canonicalIngredient: 'garlic',
      pieceDescriptor: descriptor,
      extractedName: descriptor ? `Garlic ${descriptor}` : 'Bare garlic',
      estimatedEquivalents: { g: descriptor === 'head' ? 50 : 5 },
    });
  const offers = {
    Onion: [offer('Yellow onions')],
    Garlic: [offer('Garlic')],
    Butter: [offer('Butter')],
    'Olive oil': [offer('Olive oil', '10', 'l')],
    Sugar: [offer('Sugar')],
    Milk: [offer('Milk', '10', 'l')],
    Lentils: [offer('Lentils')],
    Salt: [offer('Salt')],
  };
  const scan = await createScan(
    shop,
    [
      onion(1, { estimatedEquivalents: { g: 110 } }),
      onion(2, { pieceDescriptor: 'medium', estimatedEquivalents: { g: 220 } }),
      garlic('clove'),
      garlic('head'),
      garlic(),
      line('Butter', 1, 'package', {
        canonicalIngredient: 'butter',
        estimatedEquivalents: { g: 200 },
      }),
      line('Olive oil', 90, 'g', {
        canonicalIngredient: 'olive_oil',
        estimatedEquivalents: { ml: 100 },
      }),
      line('Sugar', 1, 'kg'),
      line('Milk', 1, 'tbsp'),
      line('Lentils', 1, 'cup', {
        canonicalIngredient: 'lentils',
        estimatedEquivalents: { g: -5 },
      }),
      line('Lentils', 2, 'cups', {
        canonicalIngredient: 'lentils',
        estimatedEquivalents: { g: Infinity },
      }),
      line('Lentils', 1, 'unknown', {
        canonicalIngredient: 'lentils',
        estimatedEquivalents: { g: 50 },
      }),
      line('Salt', 1, 'cup', {
        canonicalIngredient: 'salt',
        estimatedEquivalents: { g: 10, ml: 20 },
      }),
      line('No price', 10, 'g'),
    ],
    { offers },
  );
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'info', (event: Record<string, unknown>) => {
    events.push(event);
  });
  await scan.run();
  const saved = new Map(
    (await scan.read()).map((row) => [row.extractedName, row]),
  );
  const expected = {
    '1 each Onion': '110.000',
    '2 each Onion': '220.000',
    'Garlic clove': '5.000',
    'Garlic head': '50.000',
    '90 g Olive oil': '100.000',
    '1 kg Sugar': '1000.000',
    '1 tbsp Milk': '14.787',
  };
  for (const [name, amount] of Object.entries(expected))
    assert.equal(saved.get(name)?.baseUnitAmount, amount, name);
  const medium = saved.get('2 each Onion');
  assert.ok(medium?.conversionFactorId);
  assert.equal(
    (await factor(medium.conversionFactorId)).factor,
    '110.000000000000',
  );
  assert.notEqual(
    saved.get('Garlic clove')?.conversionFactorId,
    saved.get('Garlic head')?.conversionFactorId,
  );
  for (const name of ['1 kg Sugar', '1 tbsp Milk'])
    assert.equal(saved.get(name)?.conversionFactorId, null);
  const cost = await scan.cost();
  assert.equal(cost.linkedCount, Object.keys(expected).length);
  assert.equal(cost.costComplete, false);
  assert.equal(cost.retailPrice, null);
  assert.ok(cost.ingredientsCost > 0);
  assert.equal(
    events.filter((event) => event.outcome === 'unresolved').length,
    cost.unresolvedCount,
  );
  const large = await createScan(
    shop,
    [onion(1, { pieceDescriptor: 'large' })],
    { offers },
  );
  await large.run();
  assert.equal((await large.cost()).linkedCount, 0);
});

test('compatible price refreshes recost saved scans and changed measurements or links clear old conversions', {
  skip,
}, async (t) => {
  const shop = await createShop(t, 'ES');
  const flourOffer = offer('All-purpose flour');
  const scan = await createScan(
    shop,
    [flour(2, 'cups', { estimatedEquivalents: { g: 240 } })],
    { offers: { 'All-purpose flour': [flourOffer] } },
  );
  await scan.run();
  const [saved] = await scan.read();
  assert.ok(saved?.generalPriceId && saved.conversionFactorId);
  const sync = new SyncPersistence(db);
  const before = await sync.version(shop.id, 'recipe', scan.recipe.id);
  assert.ok(before);
  const update = await createScan(shop, [flour(2, 'cups')], {
    offers: { 'All-purpose flour': [{ ...flourOffer, itemPrice: '15' }] },
  });
  await update.run();
  const [updated] = await update.read();
  assert.ok(updated);
  assert.equal(updated.generalPriceId, saved.generalPriceId);
  assert.equal(updated.conversionFactorId, saved.conversionFactorId);
  assert.ok(
    Number(await sync.version(shop.id, 'recipe', scan.recipe.id)) > before,
  );
  assert.equal((await scan.cost()).ingredients[0]?.lineCost, 3.6);
  assert.deepEqual(await scan.read(), [saved]);
  assert.equal(scan.extractions(), 1);

  const [liquid] = await db
    .insert(schema.generalPrices)
    .values({
      manualShopId: shop.id,
      rawName: 'Liquid starter',
      rawMaterialName: 'Liquid starter',
      baseUnit: 'ml',
      baseUnitAmount: '1000',
      baseUnitCost: '0.01',
    })
    .returning();
  assert.ok(liquid);
  const edits = new RecipePersistence(db);
  const original = {
    extractedName: saved.extractedName,
    rawMaterialName: saved.rawMaterialName,
    quantity: 2,
    rawSrcUnit: 'cups',
    generalPriceId: saved.generalPriceId,
  };
  for (const { patch, amount, cost } of [
    { patch: { quantity: 3 }, amount: '709.764', cost: null },
    {
      patch: { rawMaterialName: 'Almond flour' },
      amount: '473.176',
      cost: null,
    },
    { patch: { generalPriceId: liquid.id }, amount: '473.176', cost: 4.7318 },
  ]) {
    const persisted = await createScan(shop, [flour(2, 'cups')], {
      offers: { 'All-purpose flour': [flourOffer] },
    });
    await persisted.run();
    assert.equal(
      (await persisted.read())[0]?.conversionFactorId,
      saved.conversionFactorId,
    );
    await edits.editRecipe(shop.id, persisted.recipe.id, {}, [
      { ...original, ...patch },
    ]);
    const [edited] = await persisted.read();
    assert.ok(edited);
    assert.deepEqual(
      [
        edited.baseUnit,
        edited.baseUnitAmount,
        edited.conversionFactorId,
        edited.appliedConversionFactor,
      ],
      ['ml', amount, null, null],
    );
    assert.equal((await persisted.cost()).ingredients[0]?.lineCost, cost);
  }

  const stock = await addFlourStock(shop);
  await db
    .update(inventoryItems)
    .set({ baseUnitAverageCost: 'NaN' })
    .where(eq(inventoryItems.id, stock.id));
  const noPrice = await createScan(shop, [flour(2, 'cups')], {
    offers: { 'All-purpose flour': [flourOffer] },
  });
  await noPrice.run();
  assert.deepEqual(noPrice.searches, []);
  assert.equal((await noPrice.cost()).ingredients[0]?.lineCost, null);
  await db
    .update(inventoryItems)
    .set({ baseUnitAverageCost: '0.01' })
    .where(eq(inventoryItems.id, stock.id));
  const noConversion = await createScan(
    shop,
    [flour(2, 'cups', { preparation: 'sifted' })],
    { offers: { 'All-purpose flour': [flourOffer] } },
  );
  await noConversion.run();
  assert.deepEqual(noConversion.searches, []);
  assert.equal((await noConversion.cost()).ingredients[0]?.lineCost, null);
});
