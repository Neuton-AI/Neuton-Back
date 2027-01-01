import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db as database, sql } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import { getDatabaseErrorCode } from '../src/lib/dbErrors.js';
import type { RecipeIngredient } from '../src/lib/gemini.js';
import { LoggerImpl, workerLogger } from '../src/lib/logger/index.js';
import type { MediaJobData } from '../src/lib/queue.js';
import {
  DocumentProcessingService,
  recordTerminalFailure,
  type WorkerDeps,
} from '../src/modules/processing/processing.service.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { recordProcessingFallback } from '../src/telemetry/processing.js';
import { observeDocumentCommit } from '../src/telemetry/transaction.js';
import { FakeDb } from './support/fakeDb.js';
import { priceResult } from './support/priceResult.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const shopId = '11111111-1111-1111-1111-111111111111',
  id = '22222222-2222-2222-2222-222222222222',
  quotaLeaseToken = '33333333-3333-4333-8333-333333333333',
  path = `${shopId}/receipts/a.jpg`;
test('processing success waits for the durable processed marker to commit', async (t) => {
  const events: string[] = [];
  t.mock.method(
    workerLogger,
    'child',
    () =>
      new LoggerImpl(
        {
          write: (_level, message) => {
            events.push(message ?? '');
          },
        },
        {},
        'debug',
      ),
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
          byteSize: 4,
        },
      ],
    };
    const db = new FakeDb({
      'select:mediaUploads': [[upload], [upload], [upload], [upload]],
      'select:receipts': [
        [{ id, status: 'pending', processingStartedAt: null }],
      ],
      'select:documentUsage': Array.from({ length: 2 }, () => [
        { leaseToken: quotaLeaseToken, leaseUntil: new Date() },
      ]),
      'update:documentUsage': [[{ id }]],
      'select:shops': [
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
        [{ hourlyLaborCost: '0', targetProfitMargin: '0.00' }],
      ],
    });
    if (fail) {
      db.failOn('update', 'mediaUploads', new Error('processed marker failed'));
    }
    const fakeDatabase = new Proxy(database, {
      get(_target, prop): unknown {
        const value: unknown = Reflect.get(db, prop, db);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    });
    const deps: WorkerDeps = {
      db: fakeDatabase,
      getObjectBytes: () =>
        Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
      extractRecipe: () => {
        assert.fail('expected receipt');
      },
      extractReceipt: () => {
        assert.equal(
          db.inTransaction,
          false,
          'extraction runs after the claim commits',
        );
        db.push('select', 'receipts', [
          {
            id,
            status: 'processing',
            processingStartedAt: db.callsTo('update', 'receipts')[0]?.set
              ?.processingStartedAt,
          },
        ]);
        return Promise.resolve({
          merchantName: null,
          receiptDate: null,
          totalAmount: 0,
          taxAmount: null,
          currency: 'USD',
          items: [],
        });
      },
      searchProductForCountry: () => () => Promise.resolve([]),
    };
    return new DocumentProcessingService(deps).run(
      {
        uploadId: id,
        quotaLeaseToken,
        shopId,
        uploadedBy: null,
        kind: 'receipt',
      } satisfies MediaJobData,
      {
        updateProgress: () => {
          assert.equal(db.inTransaction, false);
          return Promise.resolve();
        },
      },
    );
  };
  await assert.rejects(run(true), /processed marker failed/);
  assert.equal(events.includes('document_processing_committed'), false);
  await run(false);
  assert.equal(events.includes('document_processing_committed'), true);
});

test('overlapping receipt attempts release locks during Gemini and only the latest claim can commit', {
  skip: skipWithoutDisposableDatabase,
  timeout: 10_000,
}, async () => {
  const [shop] = await database
    .insert(schema.shops)
    .values({
      name: 'Receipt scan fixture',
      slug: randomUUID(),
      countryCode: 'IL',
    })
    .returning();
  assert.ok(shop);
  try {
    const [receipt] = await database
      .insert(schema.receipts)
      .values({ shopId: shop.id })
      .returning();
    assert.ok(receipt);
    const [upload] = await database
      .insert(schema.mediaUploads)
      .values({
        shopId: shop.id,
        kind: 'receipt',
        receiptId: receipt.id,
        queuedAt: new Date(),
        sources: [
          {
            sourceId: randomUUID(),
            storagePath: `${shop.id}/receipts/a.jpg`,
            contentType: 'image/jpeg',
            originalFilename: null,
            byteSize: 4,
          },
        ],
      })
      .returning();
    assert.ok(upload);
    const periodStart = new Date();
    await database.insert(schema.receiptUsagePeriods).values({
      shopId: shop.id,
      startsAt: periodStart,
      endsAt: new Date(Date.now() + 60_000),
      timezone: 'UTC',
    });
    const [hold] = await database
      .insert(schema.documentUsage)
      .values({
        shopId: shop.id,
        kind: 'receipt',
        documentId: upload.id,
        periodStart,
        leaseUntil: new Date(Date.now() + 60_000),
      })
      .returning();
    assert.ok(hold);
    const payload = {
      shopId: shop.id,
      kind: 'receipt',
      uploadId: upload.id,
      uploadedBy: null,
      quotaLeaseToken: hold.leaseToken,
    } satisfies MediaJobData;
    const job = { updateProgress: () => Promise.resolve() };
    const scan = (merchantName: string) => {
      let signalStarted!: () => void;
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const started = new Promise<void>((signal) => {
        signalStarted = signal;
      });
      const finish = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const deps: WorkerDeps = {
        db: database,
        getObjectBytes: () =>
          Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
        extractRecipe: () => {
          assert.fail('expected receipt');
        },
        searchProductForCountry: () => () => Promise.resolve([]),
        extractReceipt: async () => {
          signalStarted();
          await finish;
          return {
            merchantName,
            receiptDate: null,
            totalAmount: 0,
            taxAmount: null,
            currency: 'ILS',
            items: [],
          };
        },
      };
      const result = new DocumentProcessingService(deps).run(payload, job);
      return { started, resolve, reject, result, deps };
    };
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
    const [pending] = await database
      .select()
      .from(schema.receipts)
      .where(eq(schema.receipts.id, receipt.id));
    assert.equal(pending?.status, 'processing');
    assert.equal(pending.merchantName, null);
    winner.resolve();
    await winner.result;
    const [saved] = await database
      .select()
      .from(schema.receipts)
      .where(eq(schema.receipts.id, receipt.id));
    assert.equal(saved?.status, 'unverified');
    assert.equal(saved.merchantName, 'winner');
    const [usage] = await database
      .select()
      .from(schema.documentUsage)
      .where(eq(schema.documentUsage.documentId, upload.id));
    assert.ok(usage?.committedAt);
  } finally {
    await database.delete(schema.shops).where(eq(schema.shops.id, shop.id));
  }
});

test('recipe scan saves converted flour, rolls back observations on failure, and logs once after retry', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const marker = randomUUID();
  const flourKey = `all_purpose_flour_${marker.replaceAll('-', '_')}`;
  const sugarKey = `granulated_sugar_${marker.replaceAll('-', '_')}`;
  const [shop] = await database
    .insert(schema.shops)
    .values({ name: 'Recipe scan fixture', slug: marker, countryCode: 'IL' })
    .returning();
  assert.ok(shop);
  const scanData = async (name: string) => {
    const [recipe] = await database
      .insert(schema.recipes)
      .values({ shopId: shop.id, name })
      .returning();
    assert.ok(recipe);
    const [upload] = await database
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
    const [reservation] = await database
      .insert(schema.documentUsage)
      .values({
        shopId: shop.id,
        kind: 'recipe',
        documentId: upload.id,
        leaseUntil: new Date(Date.now() + 60_000),
      })
      .returning();
    assert.ok(reservation);
    return {
      recipe,
      payload: {
        uploadId: upload.id,
        kind: 'recipe',
        shopId: shop.id,
        uploadedBy: null,
        quotaLeaseToken: reservation.leaseToken,
      } satisfies MediaJobData,
    };
  };
  const flour = (grams: number): RecipeIngredient => ({
    extractedName: '2 cups all-purpose flour',
    rawMaterialName: 'All-purpose flour',
    quantity: 2,
    rawSrcUnit: 'cups',
    baseUnit: null,
    baseUnitAmount: null,
    canonicalIngredient: flourKey,
    estimatedEquivalents: { g: grams },
  });
  const sugar: RecipeIngredient = {
    ...flour(400),
    extractedName: '2 cups white sugar',
    rawMaterialName: 'White sugar',
    canonicalIngredient: sugarKey,
  };
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'info', (meta: Record<string, unknown>) => {
    events.push(meta);
  });
  const run = async (
    payload: MediaJobData,
    ingredients: RecipeIngredient[],
    modelVersion: string,
  ) => {
    const deps: WorkerDeps = {
      db: database,
      getObjectBytes: () =>
        Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
      extractReceipt: () => {
        assert.fail('expected a recipe scan');
      },
      extractRecipe: () =>
        Promise.resolve({
          name: modelVersion,
          description: null,
          yieldQuantity: 1,
          yieldUnit: 'batch',
          prepTimeMinutes: 0,
          allergens: [],
          steps: [],
          ingredients,
          modelVersion,
        }),
      searchProductForCountry: () => (name) =>
        Promise.resolve([
          priceResult({
            itemName: name,
            itemCode: `${marker}-${name}`,
            unitQty: 'kg',
            quantity: '1',
            itemPrice: '10',
          }),
        ]),
    };
    await new DocumentProcessingService(deps).run(payload, {
      updateProgress: () => Promise.resolve(),
    });
  };
  const readFlourFactor = async () => {
    const [factor] = await database
      .select()
      .from(schema.ingredientConversions)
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
    assert.deepEqual(
      events.map(({ outcome }) => outcome),
      ['miss'],
    );

    const second = await scanData('Second scan');
    events.length = 0;
    const overflow = { ...sugar, quantity: 1e24 };
    await assert.rejects(
      run(second.payload, [flour(400), sugar, overflow], 'later-model'),
      (error: unknown) => getDatabaseErrorCode(error) === '22003',
    );
    const factor = await readFlourFactor();
    assert.equal(factor.discrepancyCount, 0);
    const sugarFactors = await database
      .select()
      .from(schema.ingredientConversions)
      .where(eq(schema.ingredientConversions.canonicalIngredient, sugarKey));
    assert.equal(sugarFactors.length, 0);
    const readHistory = () =>
      database
        .select()
        .from(schema.ingredientConversionDiscrepancies)
        .where(
          eq(schema.ingredientConversionDiscrepancies.factorId, factor.id),
        );
    assert.equal((await readHistory()).length, 0);
    assert.equal(events.length, 0);

    await run(second.payload, [flour(400), sugar], 'later-model');
    await run(second.payload, [flour(400), sugar], 'later-model');
    assert.deepEqual(
      events.map(({ outcome }) => outcome),
      ['hit', 'discrepancy', 'miss'],
    );
    const discrepancy = events.find(({ outcome }) => outcome === 'discrepancy');
    assert.ok(discrepancy);
    assert.deepEqual(Object.keys(discrepancy).sort(), [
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
    assert.equal(discrepancy.freshModelVersion, 'later-model');
    assert.equal((await readFlourFactor()).discrepancyCount, 1);
    assert.equal((await readHistory()).length, 1);
    const secondCost = await costRecipe(
      shop.id,
      second.recipe,
      '0',
      '0',
      database,
    );
    assert.equal(
      secondCost.ingredients.find(
        (item) => item.rawMaterialName === 'All-purpose flour',
      )?.lineCost,
      2.4,
    );
  } finally {
    await database.delete(schema.shops).where(eq(schema.shops.id, shop.id));
  }
});

test('receipt transaction evidence requires an acknowledged settlement', async (t) => {
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'event', (event: Record<string, unknown>) => {
    events.push(event);
  });
  const unavailable = new Error('synthetic acknowledgement loss');
  await assert.rejects(
    observeDocumentCommit('receipt.commit', { uploadId: id }, 2, (step) => {
      step('upload.complete');
      step('transaction.commit');
      return Promise.reject(unavailable);
    }),
    (error) => error === unavailable,
  );
  assert.equal(events.length, 1);
  const [first] = events;
  assert.ok(first);
  assert.equal(first.outcome, 'unknown');
  assert.equal(first.failedStep, 'transaction.commit');
  assert.equal(first.attempt, 2);
  assert.equal(first.retryable, undefined);
});

test('receipt transaction evidence tracks the actual PostgreSQL settlement', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const events: Record<string, unknown>[] = [];
  t.mock.method(workerLogger, 'event', (event: Record<string, unknown>) => {
    events.push(event);
  });
  const failure = new Error('synthetic late quota failure');
  await assert.rejects(
    observeDocumentCommit('receipt.commit', { uploadId: id }, 1, (step) =>
      sql.begin(async (tx) => {
        step('receipt.save');
        await tx`create table receipt_rollback_probe (id integer)`;
        step('quota.settle');
        throw failure;
      }),
    ),
    (error) => error === failure,
  );
  const [probe] =
    await sql`select to_regclass('receipt_rollback_probe') as relation`;
  assert.equal(probe?.relation, null);

  await observeDocumentCommit('receipt.commit', { uploadId: id }, 2, (step) =>
    sql.begin(async (tx) => {
      step('receipt.save');
      await tx`select 1`;
      step('transaction.commit');
    }),
  );

  await assert.rejects(
    observeDocumentCommit('receipt.failure', { uploadId: id }, 3, (step) =>
      sql.begin(async (tx) => {
        step('failure.record');
        await tx`select 1`;
        step('quota.release');
        await tx`do $$ begin raise exception 'synthetic serialization conflict' using errcode = '40001'; end $$`;
      }),
    ),
    (error) => getDatabaseErrorCode(error) === '40001',
  );

  assert.deepEqual(
    events.map(
      ({ operation, outcome, failedStep, attempt, sqlState, retryable }) => ({
        operation,
        outcome,
        failedStep,
        attempt,
        sqlState,
        retryable,
      }),
    ),
    [
      {
        operation: 'receipt.commit',
        outcome: 'rolled_back',
        failedStep: 'quota.settle',
        attempt: 1,
        sqlState: undefined,
        retryable: false,
      },
      {
        operation: 'receipt.commit',
        outcome: 'committed',
        failedStep: undefined,
        attempt: 2,
        sqlState: undefined,
        retryable: undefined,
      },
      {
        operation: 'receipt.failure',
        outcome: 'rolled_back',
        failedStep: 'quota.release',
        attempt: 3,
        sqlState: '40001',
        retryable: true,
      },
    ],
  );
});

test('processing summary separates last completed and failed stages and records failed failure-state writes', async (t) => {
  const captured: Array<{
    event: Record<string, unknown>;
    context: Record<string, unknown> | undefined;
  }> = [];
  t.mock.method(
    workerLogger,
    'event',
    (event: Record<string, unknown>, context?: Record<string, unknown>) => {
      captured.push({ event, context });
    },
  );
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
        byteSize: 4,
      },
    ],
  };
  const db = new FakeDb({
    'select:mediaUploads': [[upload], [upload]],
    'select:receipts': [[{ id, status: 'pending', processingStartedAt: null }]],
    'select:documentUsage': [
      [{ leaseToken: quotaLeaseToken, leaseUntil: new Date() }],
    ],
    'select:shops': [
      [{ hourlyLaborCost: '0', targetProfitMargin: '0.00', countryCode: 'IL' }],
    ],
  });
  const fakeDatabase = new Proxy(database, {
    get(_target, prop): unknown {
      const value: unknown = Reflect.get(db, prop, db);
      return typeof value === 'function' ? value.bind(db) : value;
    },
  });
  const evidence: {
    receiptId?: string;
    lastCompletedStage?: string;
    failedStage?: string;
  } = {};
  const deps: WorkerDeps = {
    db: fakeDatabase,
    getObjectBytes: () =>
      Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    extractRecipe: () => {
      assert.fail('expected receipt');
    },
    extractReceipt: () =>
      Promise.reject(new Error('synthetic extraction failure')),
    searchProductForCountry: () => () => Promise.resolve([]),
  };

  await assert.rejects(
    new DocumentProcessingService(deps).run(
      {
        uploadId: id,
        quotaLeaseToken,
        shopId,
        uploadedBy: null,
        kind: 'receipt',
      } satisfies MediaJobData,
      {
        evidence,
        updateProgress: () => Promise.resolve(),
      },
    ),
    /synthetic extraction failure/,
  );

  const summary = captured.find(
    ({ event }) => event.event === 'document_processing_completed',
  );
  assert.ok(summary);
  assert.equal(summary.event.operation, 'receipt.process');
  assert.equal(summary.event.kind, 'receipt');
  assert.equal(summary.event.outcome, 'failure');
  assert.equal(summary.event.lastCompletedStage, 'receipt.download');
  assert.equal(summary.event.stage, 'receipt.extract');
  assert.equal(summary.event.documentState, 'processing');
  assert.equal(summary.context?.receiptId, id);
  assert.equal(evidence.lastCompletedStage, 'receipt.download');
  assert.equal(evidence.failedStage, 'receipt.extract');

  captured.length = 0;
  const failingDb = new FakeDb({
    'select:mediaUploads': [[upload], [upload]],
    'select:receipts': [
      [{ id, status: 'processing', processingStartedAt: null }],
    ],
    'select:documentUsage': [
      [{ leaseToken: quotaLeaseToken, leaseUntil: new Date() }],
    ],
  });
  failingDb.failOn('update', 'receipts', new Error('failure write denied'));
  const failingProxy = new Proxy(database, {
    get(_target, prop): unknown {
      const value: unknown = Reflect.get(failingDb, prop, failingDb);
      return typeof value === 'function' ? value.bind(failingDb) : value;
    },
  });
  const failureResult = await recordTerminalFailure(
    { ...deps, db: failingProxy },
    {
      uploadId: id,
      quotaLeaseToken,
      shopId,
      uploadedBy: null,
      kind: 'receipt',
    },
    new Error('synthetic terminal failure'),
  );
  assert.equal(failureResult.failurePersisted, false);
  assert.equal(failureResult.documentState, 'unknown');
  const failureEvent = captured.find(
    ({ event }) => event.event === 'document_processing_completed',
  );
  assert.ok(failureEvent);
  assert.equal(failureEvent.event.stage, 'receipt.failure');
  assert.equal(failureEvent.event.reason, 'failure_persistence_failed');
  assert.equal(failureEvent.event.failurePersisted, false);
  assert.equal(failureEvent.event.documentState, 'unknown');
});

test('processing summary matches stored PostgreSQL rows across fallback success, rollback, and persisted failure', {
  skip: skipWithoutDisposableDatabase,
  timeout: 15_000,
}, async (t) => {
  const captured: Array<{
    event: Record<string, unknown>;
    context: Record<string, unknown> | undefined;
  }> = [];
  t.mock.method(
    workerLogger,
    'event',
    (event: Record<string, unknown>, context?: Record<string, unknown>) => {
      captured.push({ event, context });
    },
  );
  const [shop] = await database
    .insert(schema.shops)
    .values({
      name: 'Processing telemetry shop',
      slug: randomUUID(),
      countryCode: 'IL',
    })
    .returning();
  assert.ok(shop);
  const periodStart = new Date();
  await database.insert(schema.receiptUsagePeriods).values({
    shopId: shop.id,
    startsAt: periodStart,
    endsAt: new Date(Date.now() + 60_000),
    timezone: 'UTC',
  });
  const createReceiptFixture = async () => {
    const [receipt] = await database
      .insert(schema.receipts)
      .values({ shopId: shop.id })
      .returning();
    assert.ok(receipt);
    const [upload] = await database
      .insert(schema.mediaUploads)
      .values({
        shopId: shop.id,
        kind: 'receipt',
        receiptId: receipt.id,
        queuedAt: new Date(),
        sources: [
          {
            sourceId: randomUUID(),
            storagePath: `${shop.id}/receipts/${receipt.id}.jpg`,
            contentType: 'image/jpeg',
            originalFilename: null,
            byteSize: 4,
          },
        ],
      })
      .returning();
    assert.ok(upload);
    const [hold] = await database
      .insert(schema.documentUsage)
      .values({
        shopId: shop.id,
        kind: 'receipt',
        documentId: upload.id,
        periodStart,
        leaseUntil: new Date(Date.now() + 60_000),
      })
      .returning();
    assert.ok(hold);
    return {
      receipt,
      upload,
      payload: {
        shopId: shop.id,
        kind: 'receipt',
        uploadId: upload.id,
        uploadedBy: null,
        quotaLeaseToken: hold.leaseToken,
      } satisfies MediaJobData,
    };
  };

  try {
    const successFixture = await createReceiptFixture();
    const deps: WorkerDeps = {
      db: database,
      getObjectBytes: () =>
        Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
      extractRecipe: () => {
        assert.fail('expected receipt');
      },
      extractReceipt: () => {
        recordProcessingFallback();
        return Promise.resolve({
          merchantName: 'Private Merchant Name',
          receiptDate: '2026-01-01',
          totalAmount: 42.5,
          taxAmount: 5,
          currency: 'ILS',
          items: [
            {
              rawName: 'Secret Milk',
              rawMaterialName: 'Milk',
              rawSku: '111',
              isSkuEnriched: false,
              quantity: 1,
              rawSrcUnit: 'l',
              srcUnit: null,
              srcUnitAmount: null,
              baseUnit: null,
              baseUnitAmount: null,
              unitPrice: 20,
              totalPrice: 20,
              confidence: 0.9,
            },
            {
              rawName: 'Unmatched Bread',
              rawMaterialName: 'Bread',
              rawSku: null,
              isSkuEnriched: false,
              quantity: 1,
              rawSrcUnit: 'unit',
              srcUnit: null,
              srcUnitAmount: null,
              baseUnit: null,
              baseUnitAmount: null,
              unitPrice: 22.5,
              totalPrice: 22.5,
              confidence: 0.8,
            },
          ],
        });
      },
      searchProductForCountry: () => (query) =>
        Promise.resolve(
          query === '111'
            ? [
                priceResult({
                  itemName: 'Secret Milk',
                  itemCode: '111',
                  unitQty: 'l',
                  quantity: '1',
                  itemPrice: '20',
                }),
              ]
            : [],
        ),
    };
    await new DocumentProcessingService(deps).run(successFixture.payload, {
      updateProgress: () => Promise.resolve(),
    });
    const [storedReceipt] = await database
      .select()
      .from(schema.receipts)
      .where(eq(schema.receipts.id, successFixture.receipt.id));
    assert.equal(storedReceipt?.status, 'unverified');
    const summary = captured.find(
      ({ event }) => event.event === 'document_processing_completed',
    );
    assert.ok(summary);
    assert.equal(summary.event.outcome, 'success');
    assert.equal(summary.event.lastCompletedStage, 'receipt.commit');
    assert.equal(summary.event.stage, undefined);
    assert.equal(summary.event.documentState, 'completed');
    assert.equal(summary.event.quotaOutcome, 'committed');
    assert.equal(summary.event.fallback, true);
    assert.equal(summary.event.itemCount, 2);
    assert.equal(summary.event.matchedItemCount, 1);
    assert.equal(summary.event.unmatchedItemCount, 1);
    assert.equal(summary.event.totalAmountMinor, 4250);
    assert.equal(summary.event.currency, 'ILS');
    assert.equal(summary.event.currencyMinorUnits, 2);
    assert.equal(
      JSON.stringify(summary).includes('Private Merchant Name'),
      false,
    );
    assert.equal(JSON.stringify(summary).includes('Secret Milk'), false);

    captured.length = 0;
    const failureFixture = await createReceiptFixture();
    const persisted = await recordTerminalFailure(
      deps,
      failureFixture.payload,
      new Error('unrecoverable receipt error'),
    );
    assert.equal(persisted.failurePersisted, true);
    assert.equal(persisted.documentState, 'failed');
    const [failedRow] = await database
      .select()
      .from(schema.receipts)
      .where(eq(schema.receipts.id, failureFixture.receipt.id));
    assert.equal(failedRow?.status, 'failed');
  } finally {
    await database.delete(schema.shops).where(eq(schema.shops.id, shop.id));
  }
});
