import './support/testEnv.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DocumentProcessingService,
  recordTerminalFailure,
  type WorkerDeps,
} from '../src/modules/processing/processing.service.js';
import { workerLogger, LoggerImpl } from '../src/lib/logger/index.js';
import { FakeDb } from './support/fakeDb.js';
import type { MediaJobData } from '../src/lib/queue.js';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db as database } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import type { RecipeIngredient } from '../src/lib/gemini.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { RecipePersistence } from '../src/modules/recipes/recipe.persistence.js';
import { ReceiptsPersistence } from '../src/modules/receipts/receipts.persistence.js';
import { priceResult } from './support/priceResult.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
const shopId = '11111111-1111-1111-1111-111111111111',
  id = '22222222-2222-2222-2222-222222222222',
  quotaLeaseToken = '33333333-3333-4333-8333-333333333333',
  path = `${shopId}/receipts/a.jpg`;
test('processing success waits for the durable processed marker to commit', async () => {
  const events: string[] = [];
  const original = workerLogger.child;
  workerLogger.child = () =>
    new LoggerImpl(
      {
        write: (_level, message) => {
          events.push(message ?? '');
        },
      },
      {},
      'debug',
    );
  const run = async (fail: boolean) => {
    const upload = {
      id,
      shopId,
      kind: 'receipt',
      receiptId: id,
      recipeId: null,
      orderId: null,
      queuedAt: new Date(),
      processedAt: null,
      sources: [
        {
          sourceId: id,
          storagePath: path,
          contentType: 'image/jpeg',
          originalFilename: null,
          byteSize: 1,
        },
      ],
    };
    const db = new FakeDb({
      'select:mediaUploads': [[upload], [upload], [upload], [upload]],
      'select:receipts': [[{ id, status: 'pending', processingStartedAt: null }]],
      'select:documentUsage': Array.from({ length: 2 }, () => [{ leaseToken: quotaLeaseToken, leaseUntil: new Date() }]),
      'update:documentUsage': [[{ id }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }]],
    });
    if (fail)
      db.failOn('update', 'mediaUploads', new Error('processed marker failed'));
    const deps = {
      db,
      getObjectBytes: async () => new Uint8Array([1]),
      extractReceipt: async () => {
        assert.equal(db.inTransaction, false, 'extraction runs after the claim commits');
        db.push('select', 'receipts', [{ id, status: 'processing',
          processingStartedAt: db.callsTo('update', 'receipts')[0]?.set?.processingStartedAt }]);
        return { merchantName: null, receiptDate: null, totalAmount: 0, taxAmount: null, currency: 'USD', items: [] };
      },
      searchProductForCountry: () => async () => [],
    } as unknown as WorkerDeps;
    return new DocumentProcessingService(deps).run(
      {
        uploadId: id,
        quotaLeaseToken,
        shopId,
        uploadedBy: null,
        kind: 'receipt',
      } satisfies MediaJobData,
      { id: 'job', updateProgress: async () => { assert.equal(db.inTransaction, false); } },
    );
  };
  try {
    await assert.rejects(run(true), /processed marker failed/);
    assert.equal(
      events.includes('receipt extracted, awaiting verification'),
      false,
    );
    await run(false);
    assert.equal(
      events.includes('receipt extracted, awaiting verification'),
      true,
    );
  } finally {
    workerLogger.child = original;
  }
});

test('overlapping receipt attempts release locks during Gemini and only the latest claim can commit', {
  skip: skipWithoutDisposableDatabase,
  timeout: 10_000,
}, async (t) => {
  const [shop] = await database.insert(schema.shops)
    .values({ name: 'Receipt scan fixture', slug: randomUUID(), countryCode: 'IL' }).returning();
  assert.ok(shop);
  const userId = randomUUID();
  try {
    const [receipt] = await database.insert(schema.receipts).values({ shopId: shop.id }).returning();
    assert.ok(receipt);
    const [upload] = await database.insert(schema.mediaUploads).values({
      shopId: shop.id, kind: 'receipt', receiptId: receipt.id, queuedAt: new Date(),
      sources: [{ sourceId: randomUUID(), storagePath: `${shop.id}/receipts/a.jpg`,
        contentType: 'image/jpeg', originalFilename: null, byteSize: 1 }],
    }).returning();
    assert.ok(upload);
    const periodStart = new Date();
    await database.insert(schema.receiptUsagePeriods).values({
      shopId: shop.id, startsAt: periodStart, endsAt: new Date(Date.now() + 60_000), timezone: 'UTC',
    });
    const [hold] = await database.insert(schema.documentUsage).values({
      shopId: shop.id, kind: 'receipt', documentId: upload.id, periodStart, leaseUntil: new Date(Date.now() + 60_000),
    }).returning();
    assert.ok(hold);
    const payload = { shopId: shop.id, kind: 'receipt', uploadId: upload.id,
      uploadedBy: null, quotaLeaseToken: hold.leaseToken } satisfies MediaJobData;
    const job = { updateProgress: async () => {} };
    const scan = (merchantName: string, createSourcePreview?: WorkerDeps['createSourcePreview']) => {
      let signalStarted!: () => void;
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const started = new Promise<void>((signal) => { signalStarted = signal; });
      const finish = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
      const deps: WorkerDeps = {
        db: database, getObjectBytes: async () => new Uint8Array([1]),
        createSourcePreview,
        extractRecipe: async () => assert.fail('expected receipt'),
        searchProductForCountry: () => async () => [
          priceResult({ itemName: 'Flour', itemCode: '123', unitQty: 'kg', quantity: '0.5' }),
        ],
        extractReceipt: async () => {
          signalStarted();
          await finish;
          return {
            merchantName, receiptDate: null, totalAmount: 24, taxAmount: null, currency: 'ILS',
            items: [{
              rawName: 'Flour', rawMaterialName: 'Flour', rawSku: '123', isSkuEnriched: false,
              quantity: null, ocrQuantityText: ' 1,234 ', rawSrcUnit: 'unit', srcUnit: 'unit',
              srcUnitAmount: null, baseUnit: null, baseUnitAmount: null,
              unitPrice: null, totalPrice: 24, confidence: null,
            }],
          };
        },
      };
      const result = new DocumentProcessingService(deps).run(payload, job);
      return { started, resolve, reject, result, deps };
    };
    await t.test('a failed upload completion rolls back receipt data and quota settlement', async () => {
      const attempt = scan('failed save', async () => ({
        storagePath: 'invalid\0preview.webp', contentType: 'image/webp', width: 1, height: 1,
      }));
      await attempt.started;
      attempt.resolve();
      await assert.rejects(attempt.result, (error: unknown) =>
        error instanceof Error && error.cause instanceof Error &&
        'code' in error.cause && error.cause.code === '22P05',
      );
      const persistence = new ReceiptsPersistence(database);
      const draft = await persistence.detail(shop.id, receipt.id);
      assert.equal(draft.status, 'processing');
      assert.equal(draft.merchantName, null);
      assert.deepEqual(draft.items, []);
      const [currentUpload] = await database.select().from(schema.mediaUploads)
        .where(eq(schema.mediaUploads.id, upload.id));
      assert.equal(currentUpload?.processedAt, null);
      const [usage] = await database.select().from(schema.documentUsage)
        .where(eq(schema.documentUsage.documentId, upload.id));
      assert.equal(usage?.committedAt, null);
      assert.ok(usage.leaseUntil);
    });
    const staleFailure = scan('stale failure');
    await staleFailure.started;
    const staleSuccess = scan('stale success');
    await staleSuccess.started;
    const winner = scan('winner');
    await winner.started;
    staleFailure.reject(new Error('stale provider failure'));
    const failure = await staleFailure.result.catch((error: unknown) => error);
    await recordTerminalFailure(staleFailure.deps, payload, failure);
    staleSuccess.resolve();
    await staleSuccess.result;
    const [pending] = await database.select().from(schema.receipts).where(eq(schema.receipts.id, receipt.id));
    assert.equal(pending?.status, 'processing');
    assert.equal(pending.merchantName, null);
    winner.resolve();
    await winner.result;
    const [saved] = await database.select().from(schema.receipts).where(eq(schema.receipts.id, receipt.id));
    assert.equal(saved?.status, 'unverified');
    assert.equal(saved.merchantName, 'winner');
    const [usage] = await database.select().from(schema.documentUsage)
      .where(eq(schema.documentUsage.documentId, upload.id));
    assert.ok(usage?.committedAt);

    await t.test('unresolved receipt quantity survives reload and the correction posts inventory', async () => {
      await database.insert(schema.users).values({ id: userId, email: `${userId}@example.test` });
      const persistence = new ReceiptsPersistence(database);
      const [line] = (await persistence.detail(shop.id, receipt.id)).items;
      assert.ok(line);
      assert.equal(line.quantity, null);
      assert.equal(line.ocrQuantityText, ' 1,234 ');
      await assert.rejects(persistence.verify(shop.id, userId, receipt.id, {
        items: [{ id: line.id, accepted: true }],
      }), { statusCode: 400 });
      assert.equal((await persistence.find(shop.id, receipt.id)).status, 'unverified');

      await persistence.verify(shop.id, userId, receipt.id, {
        items: [{ id: line.id, accepted: true, quantity: 3 }],
      });
      const verified = await persistence.detail(shop.id, receipt.id);
      assert.equal(verified.status, 'verified');
      assert.equal(verified.items[0]?.quantity, '3.000');
      assert.equal(verified.items[0]?.unitPrice, '8.0000');
      assert.equal(verified.items[0]?.ocrQuantityText, undefined);
      const [inventory] = await database.select().from(schema.inventoryItems)
        .where(eq(schema.inventoryItems.shopId, shop.id));
      assert.equal(inventory?.currentQuantity, '3.000');
      assert.equal(inventory?.baseUnitAmount, '1500.000');
      assert.equal(inventory?.baseUnitCost, '0.016000');
    });
  } finally {
    await database.delete(schema.shops).where(eq(schema.shops.id, shop.id));
    await database.delete(schema.users).where(eq(schema.users.id, userId));
  }
});

test('recipe scan saves converted flour, rolls back observations on failure, and logs once after retry', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const marker = randomUUID();
  const flourKey = `all_purpose_flour_${marker.replaceAll('-', '_')}`;
  const sugarKey = `granulated_sugar_${marker.replaceAll('-', '_')}`;
  const [shop] = await database.insert(schema.shops)
    .values({ name: 'Recipe scan fixture', slug: marker, countryCode: 'IL' }).returning();
  assert.ok(shop);
  const scanData = async (name: string) => {
    const [recipe] = await database.insert(schema.recipes).values({ shopId: shop.id, name }).returning();
    assert.ok(recipe);
    const [upload] = await database.insert(schema.mediaUploads).values({
      shopId: shop.id, kind: 'recipe', recipeId: recipe.id, queuedAt: new Date(),
      sources: [{
        sourceId: randomUUID(), storagePath: `${shop.id}/recipes/${name}.jpg`,
        contentType: 'image/jpeg', originalFilename: null, byteSize: 1,
      }],
    }).returning();
    assert.ok(upload);
    const [reservation] = await database.insert(schema.documentUsage).values({
      shopId: shop.id, kind: 'recipe', documentId: upload.id, leaseUntil: new Date(Date.now() + 60_000),
    }).returning();
    assert.ok(reservation);
    return { recipe, payload: {
      uploadId: upload.id, kind: 'recipe', shopId: shop.id,
      uploadedBy: null, quotaLeaseToken: reservation.leaseToken,
    } satisfies MediaJobData };
  };
  const flour = (grams: number): RecipeIngredient => ({
    extractedName: '2 cups all-purpose flour', rawMaterialName: 'All-purpose flour',
    quantity: 2, rawSrcUnit: 'cups', baseUnit: null, baseUnitAmount: null,
    canonicalIngredient: flourKey, estimatedEquivalents: { g: grams },
  });
  const sugar: RecipeIngredient = {
    ...flour(400), extractedName: '2 cups white sugar', rawMaterialName: 'White sugar', canonicalIngredient: sugarKey,
  };
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'info', (meta: Record<string, unknown>) => { events.push(meta); });
  const run = async (payload: MediaJobData, ingredients: RecipeIngredient[], modelVersion: string) => {
    const deps: WorkerDeps = {
      db: database,
      getObjectBytes: async () => new Uint8Array([1]),
      extractReceipt: async () => assert.fail('expected a recipe scan'),
      extractRecipe: async () => ({
        name: modelVersion, description: null, yieldQuantity: 1, yieldUnit: 'batch',
        prepTimeMinutes: 0, allergens: [], steps: [], ingredients, modelVersion,
      }),
      searchProductForCountry: () => async (name) => [
        priceResult({ itemName: name, itemCode: `${marker}-${name}`, unitQty: 'kg', quantity: '1', itemPrice: '10' }),
      ],
    };
    await new DocumentProcessingService(deps).run(payload, { id: 'job', updateProgress: async () => {} });
  };
  const readFlourFactor = async () => {
    const [factor] = await database.select().from(schema.ingredientConversions)
      .where(eq(schema.ingredientConversions.canonicalIngredient, flourKey));
    assert.ok(factor);
    return factor;
  };
  try {
    const first = await scanData('First scan');
    await run(first.payload, [flour(240)], 'original-model');
    const cost = await costRecipe(shop.id, first.recipe, '0', '0', database);
    const [line] = cost.ingredients;
    assert.equal(line?.baseUnitAmount, '240.000');
    assert.equal(line.baseUnit, 'g');
    assert.equal(line.quantity, 2);
    assert.equal(line.rawSrcUnit, 'cups');
    assert.equal(line.lineCost, 2.4);
    assert.equal(line.linked, true);
    assert.deepEqual(events.map(({ outcome }) => outcome), ['miss']);

    const second = await scanData('Second scan');
    events.length = 0;
    const overflow = { ...sugar, quantity: 1e24 };
    await assert.rejects(run(second.payload, [flour(400), sugar, overflow], 'later-model'), { code: '22003' });
    const factor = await readFlourFactor();
    assert.equal(factor.discrepancyCount, 0);
    const sugarFactors = await database.select().from(schema.ingredientConversions)
      .where(eq(schema.ingredientConversions.canonicalIngredient, sugarKey));
    assert.equal(sugarFactors.length, 0);
    const readHistory = () => database.select().from(schema.ingredientConversionDiscrepancies)
      .where(eq(schema.ingredientConversionDiscrepancies.factorId, factor.id));
    assert.equal((await readHistory()).length, 0);
    assert.equal(events.length, 0);

    await run(second.payload, [flour(400), sugar], 'later-model');
    await run(second.payload, [flour(400), sugar], 'later-model');
    assert.deepEqual(events.map(({ outcome }) => outcome), ['hit', 'discrepancy', 'miss']);
    const discrepancy = events.find(({ outcome }) => outcome === 'discrepancy');
    assert.ok(discrepancy);
    assert.deepEqual(Object.keys(discrepancy).sort(), [
      'cachedFactor', 'differencePct', 'event', 'factorId', 'freshFactor',
      'freshModelVersion', 'fromUnit', 'outcome', 'toUnit', 'tolerancePct',
    ]);
    assert.equal(discrepancy.freshModelVersion, 'later-model');
    assert.equal((await readFlourFactor()).discrepancyCount, 1);
    assert.equal((await readHistory()).length, 1);
    const secondCost = await costRecipe(shop.id, second.recipe, '0', '0', database);
    assert.equal(secondCost.ingredients.find(item => item.rawMaterialName === 'All-purpose flour')?.lineCost, 2.4);

    await t.test('unresolved recipe quantity survives reload and stays out of costing until edited', async () => {
      const draft = await scanData('Ambiguous scan');
      await run(draft.payload, [{
        ...flour(500), quantity: null, ocrQuantityText: ' 1,234 ', rawSrcUnit: 'kg',
      }], 'ambiguous-model');
      const before = await costRecipe(shop.id, draft.recipe, '0', '0', database);
      const [ingredient] = before.ingredients;
      assert.ok(ingredient);
      assert.equal(ingredient.ocrQuantityText, ' 1,234 ');
      assert.equal(ingredient.baseUnitAmount, null);
      assert.equal(ingredient.lineCost, null);
      assert.equal(before.costComplete, false);

      const persistence = new RecipePersistence(database);
      await assert.rejects(persistence.verifyRecipe(shop.id, draft.recipe.id, {}), { statusCode: 409 });
      await persistence.editRecipe(shop.id, draft.recipe.id, {}, [{
        extractedName: ingredient.extractedName, rawMaterialName: ingredient.rawMaterialName,
        quantity: 1.234, rawSrcUnit: 'kg', generalPriceId: ingredient.generalPriceId,
      }]);
      const verified = await persistence.verifyRecipe(shop.id, draft.recipe.id, {});
      assert.equal(verified.status, 'verified');
      const after = await costRecipe(shop.id, draft.recipe, '0', '0', database);
      assert.equal(after.ingredients[0]?.quantity, 1.234);
      assert.equal(after.ingredients[0]?.ocrQuantityText, undefined);
      assert.equal(after.ingredients[0]?.baseUnitAmount, '1234.000');
      assert.equal(after.costComplete, true);
    });
  } finally {
    await database.delete(schema.shops).where(eq(schema.shops.id, shop.id));
  }
});
