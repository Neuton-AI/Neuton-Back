import { asyncTestResult } from './support/asyncTestResult.js';
import { priceResult } from './support/priceResult.js';
import { requireTestValue } from './support/requireTestValue.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { UnrecoverableError } from 'bullmq';
import type { ReceiptExtraction, RecipeExtraction } from '../src/lib/gemini.js';
import { PROCESSING_FAILURE_MESSAGE } from '../src/lib/jobErrors.js';
import { LoggerImpl, workerLogger } from '../src/lib/logger/index.js';
import { searchProductForCountry } from '../src/lib/supermarket/product-search.js';
import type {
  ProcessingDocument,
  ProcessingJob,
} from '../src/modules/processing/contracts.js';
import { runBillingSweep, runWorkerSweep } from '../src/telemetry/scheduled.js';
import {
  findOrCreateInventoryItem,
  processReceipt,
  processRecipe,
  recordFinalJobFailure,
  recordTerminalFailure,
  runJob,
  type WorkerDeps,
} from '../src/worker.js';
import {
  availableRecipeQuota,
  FakeDb,
  type FakeResponses,
} from './support/fakeDb.js';
import { testDatabase } from './support/testDatabase.js';
import { readTestResponseField } from './support/testResponse.js';

const SHOP_ID = '11111111-1111-1111-1111-111111111111';
const UPLOAD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LEASE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RECIPE_ROW = { id: 'rec-1', status: 'pending' };
const STORAGE_PATH = `${SHOP_ID}/receipts/abc123.jpg`;

interface ExtractionStubs {
  receipt?: ReceiptExtraction | null;
  recipe?: RecipeExtraction | null;
}

interface Harness {
  db: FakeDb;
  deps: WorkerDeps;
  job: ProcessingJob & {
    getState: () => Promise<'unknown'>;
  };
  jobData: ProcessingDocument;
  /** Records the storage key and payload the handler handed to the extractors. */
  extracted: { storagePath: string | null; mimeType: string; data: string }[];
}

const DEFAULT_SHOP = {
  hourlyLaborCost: '0',
  targetProfitMargin: '0.00',
  countryCode: 'ES',
};

/**
 * Every handler now starts by confirming the shop still exists: a shop deleted
 * while its document is queued must stop the work. The handlers read the shop
 * once or twice, so pad whatever a
 * test scripted with its last row instead of consuming the queue empty.
 */
function shopResponses(responses: FakeResponses = {}): FakeResponses {
  const scripted = responses['select:shops'];
  if (!scripted?.length) {
    return {
      ...responses,
      'select:shops': [[DEFAULT_SHOP], [DEFAULT_SHOP], [DEFAULT_SHOP]],
    };
  }
  const last = scripted[scripted.length - 1];
  return { ...responses, 'select:shops': [...scripted, last, last] };
}

function harness(
  options: {
    responses?: FakeResponses;
    extractions?: ExtractionStubs;
    data?: Partial<ProcessingDocument>;
  } = {},
): Harness {
  const db = new FakeDb({
    ...availableRecipeQuota,
    'select:recipes': [[RECIPE_ROW]],
    ...shopResponses(options.responses),
  });
  const extracted: Harness['extracted'] = [];
  const jobData: ProcessingDocument = {
    shopId: SHOP_ID,
    uploadedBy: null,
    kind: 'receipt',
    uploadId: UPLOAD_ID,
    quotaLeaseToken: LEASE,
    documentId: options.data?.kind === 'recipe' ? RECIPE_ROW.id : 'rcpt-1',
    sources: [
      {
        sourceId: UPLOAD_ID,
        storagePath: STORAGE_PATH,
        contentType: 'image/jpeg',
        byteSize: 4,
        originalFilename: 'receipt.jpg',
      },
    ],
    ...options.data,
  };

  const record = (mimeType: string, data: string) => {
    extracted.push({
      storagePath: jobData.sources[0]?.storagePath ?? null,
      mimeType,
      data,
    });
  };

  const deps: WorkerDeps = {
    db: testDatabase(db),
    searchProductForCountry: () => () => Promise.resolve([]),
    getObjectBytes: () =>
      Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    extractReceipt: (input) => {
      record(input.mimeType, input.data);
      return Promise.resolve(options.extractions?.receipt ?? null);
    },
    extractRecipe: (input) => {
      record(input.mimeType, input.data);
      return Promise.resolve(options.extractions?.recipe ?? null);
    },
  };

  return {
    db,
    deps,
    jobData,
    extracted,
    job: {
      getState: () =>
        asyncTestResult(() => assert.fail('Unexpected job state lookup')),
      updateProgress: () => Promise.resolve(undefined),
    },
  };
}

function insertedRows(values: unknown): unknown[] {
  assert.ok(Array.isArray(values));
  return values;
}

function receipt(
  overrides: Partial<ReceiptExtraction> = {},
): ReceiptExtraction {
  return {
    merchantName: 'Shufersal',
    receiptDate: '2026-09-30',
    totalAmount: null,
    taxAmount: 12.3,
    currency: 'ILS',
    items: [
      {
        rawName: 'Flour',
        rawMaterialName: 'Wheat flour',
        quantity: 2,
        rawSku: null,
        isSkuEnriched: false,
        rawSrcUnit: 'kg',
        srcUnitAmount: null,
        baseUnit: null,
        baseUnitAmount: null,
        srcUnit: 'kg',
        unitPrice: 3.5,
        totalPrice: 7,
        confidence: 0.9123,
      },
    ],
    ...overrides,
  };
}

/** Scripted rows for one extracted item. No inventory rows: the worker never asks for any. */
const ONE_ITEM_EXTRACTED = {
  'insert:receiptItems': [[{ id: 'ri-1' }]],
} satisfies FakeResponses;

// ---------------------------------------------------------------------------
// findOrCreateInventoryItem
// ---------------------------------------------------------------------------

test('inventory lookup: a blank name is rejected without touching the database', async () => {
  const { db, deps } = harness();

  assert.equal(
    await findOrCreateInventoryItem(deps, SHOP_ID, '   ', 'kg'),
    null,
  );
  assert.equal(db.calls.length, 0);
});

test('inventory lookup: an exact name match short-circuits the fuzzy search', async () => {
  const { db, deps } = harness({
    responses: { 'select:inventoryItems': [[{ id: 'inv-1', name: 'Flour' }]] },
  });

  assert.equal(
    await findOrCreateInventoryItem(deps, SHOP_ID, ' Flour ', 'kg'),
    'inv-1',
  );
  assert.equal(db.callsTo('select', 'inventoryItems').length, 1);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('inventory lookup: a substring match reuses the row instead of inserting', async () => {
  const { db, deps } = harness({
    responses: { 'select:inventoryItems': [[{ id: 'inv-2', name: 'Flour' }]] },
  });

  assert.equal(
    await findOrCreateInventoryItem(deps, SHOP_ID, 'flour', 'kg'),
    'inv-2',
  );
  assert.equal(db.callsTo('select', 'inventoryItems').length, 1);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('inventory lookup: an unknown name is created at zero stock', async () => {
  const { db, deps } = harness({
    responses: {
      'select:inventoryItems': [[]],
      'insert:inventoryItems': [[{ id: 'inv-3' }]],
    },
  });

  assert.equal(
    await findOrCreateInventoryItem(deps, SHOP_ID, '  Tahini ', 'kg'),
    'inv-3',
  );
  assert.deepEqual(db.onlyCallTo('insert', 'inventoryItems').values, {
    shopId: SHOP_ID,
    name: 'Tahini',
    rawMaterialName: 'Tahini',
    unit: 'kg',
    baseUnit: 'kg',
    baseUnitAmount: '0.000',
    baseUnitCost: '0.000000',
    currentQuantity: '0.000',
  });
});

test('inventory lookup: only the six known units are stored, anything else becomes "unit"', async () => {
  const cases: Array<[string | null, string]> = [
    ['kg', 'kg'],
    ['g', 'g'],
    ['ml', 'ml'],
    ['pack', 'pack'],
    ['lbs', 'unit'],
    ['null', 'unit'],
    ['', 'unit'],
    [null, 'unit'],
  ];

  for (const [supplied, expected] of cases) {
    const { db, deps } = harness({
      responses: {
        'select:inventoryItems': [[]],
        'insert:inventoryItems': [[{ id: 'inv-4' }]],
      },
    });
    await findOrCreateInventoryItem(deps, SHOP_ID, 'Saffron', supplied);
    const created = db.onlyCallTo('insert', 'inventoryItems').values;
    const unit = readTestResponseField(created, 'unit');
    assert.equal(
      unit,
      expected,
      `unit ${String(supplied)} became ${String(unit)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// processReceipt
// ---------------------------------------------------------------------------

test('receipt: hands a receipt to review inside one transaction when ranked search fails', async (t) => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      ...ONE_ITEM_EXTRACTED,
    },
    extractions: { receipt: receipt() },
  });

  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) =>
    asyncTestResult(() => {
      requests.push(url);
      assert.equal(
        new Headers(init.headers).get('authorization'),
        'Bearer synthetic-scrapy-key',
      );
      if (url.searchParams.has('alternativeQuery')) {
        return Response.json(
          { error: { code: 'UNAVAILABLE' } },
          { status: 503 },
        );
      }
      return Response.json([]);
    }),
  );
  deps.searchProductForCountry = searchProductForCountry;
  await processReceipt(deps, jobData, job);

  assert.deepEqual(
    requests.map((url) => Object.fromEntries(url.searchParams)),
    [
      { country: 'ES', queryType: 'name', q: 'Flour' },
      {
        country: 'ES',
        queryType: 'name',
        q: 'Flour',
        alternativeQuery: 'Wheat flour',
      },
    ],
  );
  assert.equal(db.transactionCount, 1);

  const removal = db.onlyCallTo('delete', 'receiptItems');
  assert.equal(
    removal.inTransaction,
    true,
    'old lines must be removed inside the transaction',
  );

  const line = db.onlyCallTo('insert', 'receiptItems');
  assert.equal(line.inTransaction, true);
  assert.deepEqual(line.values, {
    shopId: SHOP_ID,
    receiptId: 'rcpt-1',
    // The worker only extracts. A null link is the durable "not yet accepted"
    // marker `POST /receipts/:id/verify` reads.
    inventoryItemId: null,
    rawName: 'Flour',
    quantity: '2.000',
    rawMaterialName: 'Wheat flour',
    unitPrice: '3.5000',
    totalPrice: '7.00',
    srcUnit: 'kg',
    rawSku: null,
    rawSrcUnit: 'kg',
    srcUnitAmount: null,
    baseUnit: 'g',
    baseUnitAmount: null,
    confidence: '0.912',
  });

  const header = requireTestValue(
    db
      .callsTo('update', 'receipts')
      .find((c) => c.set?.status === 'unverified'),
  );
  const patch = requireTestValue(header.set);
  assert.equal(patch.status, 'unverified');
  assert.equal(
    patch.progressStage,
    'completed',
    'the worker is done even though the receipt is not',
  );
  assert.equal(patch.progressMessage, 'Ready for verification');
  assert.equal(patch.totalAmount, '7.00');
  assert.equal(patch.taxAmount, '12.30');
  assert.equal(patch.currency, 'ILS');
  assert.equal(patch.receiptDate, '2026-09-30');
  assert.equal(patch.merchantName, 'Shufersal');
  assert.equal(
    patch.errorMessage,
    null,
    'a previous failure message must be cleared',
  );
});

test('receipt: the header total falls back to the sum of the line totals', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      ...ONE_ITEM_EXTRACTED,
    },
    extractions: {
      receipt: receipt({
        items: [
          {
            rawName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 2,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: 'kg',
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: 3.5,
            totalPrice: 7,
            confidence: 0.9,
          },
          {
            rawName: 'Oil',
            rawMaterialName: 'Oil',
            quantity: 1,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: null,
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: 'l',
            unitPrice: 10,
            totalPrice: null,
            confidence: 0.5,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const patch = requireTestValue(
    requireTestValue(
      db
        .callsTo('update', 'receipts')
        .find((c) => c.set?.status === 'unverified'),
    ).set,
  );
  assert.equal(patch.totalAmount, '7.00');
});

test('receipt: a total reported by the model wins over the derived sum', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      ...ONE_ITEM_EXTRACTED,
    },
    extractions: { receipt: receipt({ totalAmount: 42.5 }) },
  });

  await processReceipt(deps, jobData, job);

  const patch = requireTestValue(
    requireTestValue(
      db
        .callsTo('update', 'receipts')
        .find((c) => c.set?.status === 'unverified'),
    ).set,
  );
  assert.equal(patch.totalAmount, '42.50');
});

test('runJob: a missing receipt stops before reading storage or writing a document', async () => {
  const { db, deps, job, jobData } = groupedHarness({
    extractions: { receipt: receipt() },
  });
  db.prepend('select', 'receipts', []);
  deps.getObjectBytes = () =>
    asyncTestResult(() => assert.fail('Missing receipt must stop processing'));

  await runJob(jobData, job, deps);

  assert.equal(db.callsTo('update', 'receipts').length, 0);
  assert.equal(db.callsTo('insert', 'receiptItems').length, 0);
  assert.equal(db.callsTo('update', 'documentUsage').length, 0);
});

test('receipt: unreadable fields are stored as null rather than as placeholders', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      'insert:receiptItems': [[{ id: 'ri-1' }]],
    },
    extractions: {
      receipt: receipt({
        taxAmount: null,
        items: [
          {
            rawName: 'Mystery',
            rawMaterialName: 'Mystery',
            quantity: null,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: null,
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: null,
            totalPrice: null,
            confidence: null,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values;
  assert.equal(readTestResponseField(line, 'quantity'), null);
  assert.equal(readTestResponseField(line, 'unitPrice'), null);
  assert.equal(readTestResponseField(line, 'totalPrice'), null);
  assert.equal(readTestResponseField(line, 'confidence'), null);
  assert.equal(readTestResponseField(line, 'srcUnit'), null);

  const patch = requireTestValue(
    requireTestValue(
      db
        .callsTo('update', 'receipts')
        .find((c) => c.set?.status === 'unverified'),
    ).set,
  );
  assert.equal(patch.taxAmount, null);
  assert.equal(patch.totalAmount, '0.00');
});

test('receipt: a missing line total is derived from quantity x unit price', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      'insert:receiptItems': [[{ id: 'ri-1' }]],
    },
    extractions: {
      receipt: receipt({
        totalAmount: null,
        items: [
          {
            rawName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 2,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: 'kg',
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: 3.5,
            totalPrice: null,
            confidence: 1,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values;
  assert.equal(readTestResponseField(line, 'totalPrice'), '7.00');
  assert.equal(readTestResponseField(line, 'unitPrice'), '3.5000');
});

test('receipt: a missing unit price is derived from total / quantity', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      'insert:receiptItems': [[{ id: 'ri-1' }]],
    },
    extractions: {
      receipt: receipt({
        totalAmount: null,
        items: [
          {
            rawName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 2,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: 'kg',
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: null,
            totalPrice: 7,
            confidence: 1,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values;
  assert.equal(readTestResponseField(line, 'unitPrice'), '3.5000');
  assert.equal(readTestResponseField(line, 'totalPrice'), '7.00');
});

test('receipt: derivation never divides by zero or invents from nothing', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      'insert:receiptItems': [[{ id: 'ri-1' }], [{ id: 'ri-2' }]],
    },
    extractions: {
      receipt: receipt({
        totalAmount: null,
        items: [
          {
            rawName: 'ZeroQty',
            rawMaterialName: 'ZeroQty',
            quantity: 0,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: 'kg',
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: null,
            totalPrice: 7,
            confidence: 1,
          },
          {
            rawName: 'Mystery',
            rawMaterialName: 'Mystery',
            quantity: null,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: null,
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: null,
            totalPrice: null,
            confidence: null,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const lines = db.callsTo('insert', 'receiptItems').map((c) => c.values);
  assert.equal(readTestResponseField(lines, 0, 'unitPrice'), null);
  assert.equal(readTestResponseField(lines, 0, 'totalPrice'), '7.00');
  assert.equal(readTestResponseField(lines, 1, 'unitPrice'), null);
  assert.equal(readTestResponseField(lines, 1, 'totalPrice'), null);
});

test('receipt: extraction never touches inventory, however well-formed the line is', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:receipts': [[{ id: 'rcpt-1' }]],
      'insert:receiptItems': [[{ id: 'ri-1' }]],
    },
    extractions: {
      receipt: receipt({
        totalAmount: 7,
        items: [
          {
            rawName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 2,
            rawSku: null,
            isSkuEnriched: false,
            rawSrcUnit: 'kg',
            srcUnitAmount: null,
            baseUnit: null,
            baseUnitAmount: null,
            srcUnit: null,
            unitPrice: 3.5,
            totalPrice: 7,
            confidence: 1,
          },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  // A fully-priced line with a quantity and a unit is exactly the case that
  // used to move stock. Since N-28 nothing does, so a wrong AI reading can only
  // cost a reviewer's time — never the on-hand count.
  assert.equal(
    db.callsTo('select', 'inventoryItems').length,
    0,
    'no SKU lookup',
  );
  assert.equal(
    db.callsTo('insert', 'inventoryItems').length,
    0,
    'no SKU created',
  );
  assert.equal(
    db.callsTo('update', 'inventoryItems').length,
    0,
    'no stock moved',
  );
});

test('receipt: an unusable model response fails the job', async () => {
  const { deps, job, jobData } = harness({ extractions: { receipt: null } });

  await assert.rejects(
    () => processReceipt(deps, jobData, job),
    /Gemini returned no parsable receipt extraction/,
  );
});

test('receipt: rejects an empty source group', async () => {
  const { deps, job, jobData } = harness({
    data: { sources: [] },
    extractions: { receipt: receipt() },
  });

  await assert.rejects(
    () => processReceipt(deps, jobData, job),
    /Document has no sources/,
  );
});

test('receipt: the document bytes are fetched by storage path and sent base64-encoded', async () => {
  const { deps, job, jobData, extracted } = harness({
    responses: { 'select:receipts': [[]] },
    extractions: { receipt: receipt() },
  });

  await processReceipt(deps, jobData, job);

  assert.deepEqual(extracted, [
    {
      storagePath: STORAGE_PATH,
      mimeType: 'image/jpeg',
      data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'),
    },
  ]);
});

// ---------------------------------------------------------------------------
// processRecipe
// ---------------------------------------------------------------------------

const RECIPE = {
  name: 'Focaccia',
  description: 'No-knead',
  prepTimeMinutes: 30,
  yieldQuantity: 8,
  yieldUnit: 'trays',
  allergens: ['gluten'],
  steps: [{ stepNumber: 1, instruction: 'Bake.' }],
  ingredients: [
    {
      extractedName: 'Flour',
      rawMaterialName: 'Flour',
      quantity: 2,
      rawSrcUnit: 'kg',
      baseUnit: null,
      baseUnitAmount: null,
    },
    {
      extractedName: 'Salt',
      rawMaterialName: 'Salt',
      quantity: 0.25,
      rawSrcUnit: 'kg',
      baseUnit: null,
      baseUnitAmount: null,
    },
  ],
};

function recipeHarness(options: Parameters<typeof harness>[0] = {}) {
  return harness({ ...options, data: { kind: 'recipe', ...options.data } });
}

test('recipe: stores the recipe and links only the ingredients it could price', async () => {
  const flour = {
    id: 'inv-flour',
    rawMaterialName: 'Flour',
    name: 'Flour',
    baseUnit: 'g',
    cost: '0.01',
  };
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'select:shops': [
        [{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }],
      ],
      'select:inventoryItems': [[flour], [flour]],
      'insert:inventoryItems': [[{ id: 'inv-flour' }]],
      'insert:recipeIngredients': [[]],
    },
    extractions: { recipe: RECIPE },
  });

  await processRecipe(deps, jobData, job);

  const recipeRow = requireTestValue(
    db.callsTo('update', 'recipes').at(-1)?.set,
  );
  assert.equal(recipeRow.name, 'Focaccia');
  assert.equal(recipeRow.yieldQuantity, '8.000');
  assert.equal(recipeRow.yieldUnit, 'trays');
  assert.equal(recipeRow.prepTimeMinutes, 30);

  const bill = db.onlyCallTo('insert', 'recipeIngredients').values;
  assert.deepEqual(bill, [
    {
      shopId: SHOP_ID,
      recipeId: 'rec-1',
      inventoryItemId: flour.id,
      extractedName: 'Flour',
      rawMaterialName: 'Flour',
      quantity: '2.000',
      rawSrcUnit: 'kg',
      baseUnit: 'g',
      baseUnitAmount: '2000.000',
    },
    {
      shopId: SHOP_ID,
      recipeId: 'rec-1',
      inventoryItemId: null,
      extractedName: 'Salt',
      rawMaterialName: 'Salt',
      quantity: '0.250',
      rawSrcUnit: 'kg',
      baseUnit: null,
      baseUnitAmount: null,
    },
  ]);

  const createdCalls = db.callsTo('insert', 'inventoryItems');
  assert.ok(
    createdCalls.length === 0,
    'SKU creation must not happen for recipe path',
  );
});

test('recipe: a duplicate name is suffixed instead of failing the job', async () => {
  for (const [duplicates, expected] of [
    [1, 'Focaccia (2)'],
    [2, 'Focaccia (3)'],
  ] as const) {
    const { db, deps, job, jobData } = recipeHarness({
      responses: {
        'select:recipes': [[RECIPE_ROW], [{ count: duplicates }]],
      },
      extractions: { recipe: { ...RECIPE, ingredients: [] } },
    });

    await processRecipe(deps, jobData, job);

    const recipeRow = requireTestValue(
      db.callsTo('update', 'recipes').at(-1)?.set,
    );
    assert.equal(recipeRow.name, expected);
  }
});

test('recipe: searches full ingredient phrases concurrently and saves matches in line order', async (t) => {
  const rawMaterialName = 'Unsweetened oat milk';
  const ingredient = requireTestValue(RECIPE.ingredients[0]);
  const names = [
    ` ${rawMaterialName} `,
    'Almond flour',
    'Unknown spice',
    'Unavailable spice',
    'unsweetened  oat milk',
    'unavailable  spice',
  ];
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'insert:generalPrices': [[{ id: 'price-almond' }], [{ id: 'price-oat' }]],
    },
    extractions: {
      recipe: {
        ...RECIPE,
        ingredients: names.map((name) => ({
          ...ingredient,
          extractedName: name.trim(),
          rawMaterialName: name,
        })),
      },
    },
  });
  const requests: URL[] = [];
  const pending = new Map<string | null, (response: Response) => void>();
  let releaseRemaining = false;
  const fetchMock = t.mock.method(
    globalThis,
    'fetch',
    (url: URL, init: RequestInit) =>
      new Promise<Response>((resolve) => {
        if (releaseRemaining) {
          resolve(Response.json([]));
          return;
        }
        requests.push(url);
        assert.equal(
          new Headers(init.headers).get('authorization'),
          'Bearer synthetic-scrapy-key',
        );
        assert.equal(
          db.transactionCount,
          0,
          'external searches precede the save transaction',
        );
        pending.set(url.searchParams.get('q'), resolve);
      }),
  );
  deps.searchProductForCountry = searchProductForCountry;
  const processing = processRecipe(deps, jobData, job);
  try {
    await setImmediate();
    const queries = [
      rawMaterialName,
      'Almond flour',
      'Unknown spice',
      'Unavailable spice',
    ];
    assert.deepEqual(
      requests.map((url) => Object.fromEntries(url.searchParams)),
      queries.map((q) => ({ country: 'ES', queryType: 'name', q })),
    );

    requireTestValue(pending.get('Unavailable spice'))(
      new Response(null, { status: 503 }),
    );
    requireTestValue(pending.get('Unknown spice'))(Response.json([]));
    for (const name of ['Almond flour', rawMaterialName]) {
      if (name === rawMaterialName) {
        await setImmediate();
        assert.equal(db.transactionCount, 0);
      }
      requireTestValue(pending.get(name))(
        Response.json([
          priceResult({
            countryCode: 'ES',
            itemName: name,
            itemPrice: '5',
            unitQty: 'kg',
            quantity: '1',
          }),
        ]),
      );
    }
  } finally {
    releaseRemaining = true;
    for (const resolve of pending.values()) resolve(Response.json([]));
    try {
      await processing;
    } finally {
      fetchMock.mock.restore();
    }
  }
  const insert = db.onlyCallTo('insert', 'recipeIngredients');
  assert.deepEqual(
    insertedRows(insert.values).map((row) =>
      readTestResponseField(row, 'generalPriceId'),
    ),
    ['price-oat', 'price-almond', undefined, undefined, 'price-oat', undefined],
  );
  assert.deepEqual(
    db
      .callsTo('insert', 'generalPrices')
      .map(({ values, inTransaction }) => [
        readTestResponseField(values, 'rawMaterialName'),
        readTestResponseField(values, 'countryCode'),
        inTransaction,
      ]),
    [
      ['almond flour', 'ES', true],
      ['unsweetened oat milk', 'ES', true],
    ],
  );
  assert.equal(insert.inTransaction, true);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('recipe: queue redelivery preserves completed extractions and verified recipes', async () => {
  for (const status of ['unverified', 'verified']) {
    const { db, deps, job, jobData, extracted } = recipeHarness({
      responses: {
        'select:recipes': [[{ id: 'rec-1', status }]],
      },
    });
    await processRecipe(deps, jobData, job);
    assert.equal(extracted.length, 0);
    assert.equal(db.callsTo('update', 'recipes').length, 0);
    assert.equal(db.callsTo('delete', 'recipeIngredients').length, 0);
  }
});

test('recipe: missing inventory cost and contradictory top search results leave lines unresolved', async () => {
  const flour = { id: 'inv-flour', name: 'Flour', baseUnit: 'g', cost: null };
  const { db, deps, job, jobData } = recipeHarness({
    responses: { 'select:inventoryItems': [[flour], [flour]] },
    extractions: {
      recipe: {
        ...RECIPE,
        ingredients: [
          requireTestValue(RECIPE.ingredients[0]),
          {
            ...requireTestValue(RECIPE.ingredients[0]),
            extractedName: 'Almond flour',
            rawMaterialName: 'Almond flour',
            canonicalIngredient: 'almond_flour',
          },
        ],
      },
    },
  });
  const queries: string[] = [];
  deps.searchProductForCountry = () => (query) =>
    asyncTestResult(() => {
      queries.push(query);
      return [
        priceResult({
          itemName: 'Wheat flour',
          itemPrice: '10',
          quantity: '1',
          unitQty: 'kg',
          score: 9,
        }),
        priceResult({
          itemName: 'Almond flour',
          itemPrice: '10',
          quantity: '1',
          unitQty: 'kg',
          score: 8,
        }),
      ];
    });
  await processRecipe(deps, jobData, job);
  const bill = db.onlyCallTo('insert', 'recipeIngredients').values;
  assert.deepEqual(queries, ['Almond flour']);
  assert.deepEqual(
    insertedRows(bill).map((row) => [
      readTestResponseField(row, 'inventoryItemId'),
      readTestResponseField(row, 'baseUnit'),
      readTestResponseField(row, 'baseUnitAmount'),
    ]),
    [
      [flour.id, null, null],
      [null, null, null],
    ],
  );
  assert.equal(db.callsTo('insert', 'generalPrices').length, 0);
});

test('recipe: saves persist converted amounts without using package quantities', async () => {
  const ingredients = [
    {
      ...requireTestValue(RECIPE.ingredients[0]),
      quantity: 0.2,
      rawSrcUnit: 'kg',
    },
    {
      ...requireTestValue(RECIPE.ingredients[0]),
      extractedName: 'Milk',
      rawMaterialName: 'Milk',
      quantity: 0.5,
      rawSrcUnit: 'l',
    },
    {
      ...requireTestValue(RECIPE.ingredients[0]),
      extractedName: 'Egg',
      rawMaterialName: 'Egg',
      quantity: 2,
      rawSrcUnit: 'pieces',
    },
    {
      ...requireTestValue(RECIPE.ingredients[0]),
      quantity: 0.5,
      rawSrcUnit: 'bag',
    },
  ];
  const inventory = [
    { id: 'inv-flour', name: 'Flour', baseUnit: 'g', cost: '0.01' },
    { id: 'inv-milk', name: 'Milk', baseUnit: 'ml', cost: '0.01' },
    { id: 'inv-egg', name: 'Egg', baseUnit: 'each', cost: '0.01' },
  ];
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'select:inventoryItems': [inventory, inventory],
    },
    extractions: {
      recipe: {
        ...RECIPE,
        ingredients: ingredients.map((line) => ({
          ...line,
          baseUnit: null,
          baseUnitAmount: null,
        })),
      },
    },
  });
  await processRecipe(deps, jobData, job);
  const rows = db.onlyCallTo('insert', 'recipeIngredients').values;
  assert.deepEqual(
    insertedRows(rows).map((row) => ({
      baseUnit: readTestResponseField(row, 'baseUnit'),
      baseUnitAmount: readTestResponseField(row, 'baseUnitAmount'),
    })),
    [
      { baseUnit: 'g', baseUnitAmount: '200.000' },
      { baseUnit: 'ml', baseUnitAmount: '500.000' },
      { baseUnit: 'each', baseUnitAmount: '2.000' },
      { baseUnit: null, baseUnitAmount: null },
    ],
  );
  assert.equal(requireTestValue(ingredients[0]).baseUnitAmount, null);
});

test('recipe: a missing or non-positive yield falls back to a single portion', async () => {
  for (const yieldQuantity of [null, 0, -4]) {
    const { db, deps, job, jobData } = recipeHarness({
      responses: {
        'select:inventoryItems': [[], []],
        'insert:inventoryItems': [[]],
      },
      extractions: {
        recipe: { ...RECIPE, yieldQuantity, yieldUnit: null, ingredients: [] },
      },
    });

    await processRecipe(deps, jobData, job);

    const recipeRow = requireTestValue(
      db.callsTo('update', 'recipes').at(-1)?.set,
    );
    assert.equal(recipeRow.yieldQuantity, '1.000');
    assert.equal(recipeRow.yieldUnit, 'portion');
  }
});

test('recipe: a negative prep time is clamped to zero', async () => {
  const { db, deps, job, jobData } = recipeHarness({
    responses: {},
    extractions: {
      recipe: { ...RECIPE, prepTimeMinutes: -20, ingredients: [] },
    },
  });

  await processRecipe(deps, jobData, job);

  const recipeRow = requireTestValue(
    db.callsTo('update', 'recipes').at(-1)?.set,
  );
  assert.equal(recipeRow.prepTimeMinutes, 0);
});

test('recipe: a nameless or unusable extraction fails the job', async () => {
  const { deps, job, jobData } = recipeHarness({
    extractions: { recipe: null },
  });
  await assert.rejects(
    () => processRecipe(deps, jobData, job),
    /Gemini returned no parsable recipe extraction/,
  );

  const nameless = recipeHarness({
    extractions: { recipe: { ...RECIPE, name: null } },
  });
  await assert.rejects(
    () => processRecipe(nameless.deps, nameless.jobData, nameless.job),
    /Gemini returned no parsable recipe extraction/,
  );
});

test('recipe: requires an existing pending recipe', async () => {
  const { db, deps, job, jobData } = recipeHarness({
    responses: { 'select:recipes': [[]] },
    extractions: { recipe: { ...RECIPE, ingredients: [] } },
  });

  await assert.rejects(
    () => processRecipe(deps, jobData, job),
    /Upload has no associated recipe/,
  );
  assert.equal(db.callsTo('insert', 'recipeIngredients').length, 0);
});

test('recipe: a job that fails its transaction leaves no orphan inventory rows', async () => {
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'select:shops': [
        [{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }],
      ],
      'select:inventoryItems': [[{ id: 'inv-flour', name: 'Flour' }]],
      'insert:inventoryItems': [],
    },
    extractions: { recipe: RECIPE },
  });
  // The duplicate-key insert from the issue repro: two extracted lines resolving
  // to the same SKU trips recipe_ingredients_recipe_id_inventory_item_id_unique.
  db.failOn(
    'insert',
    'recipeIngredients',
    new Error(
      'duplicate key value violates unique constraint "recipe_ingredients_recipe_id_inventory_item_id_unique"',
    ),
  );

  await assert.rejects(
    () => processRecipe(deps, jobData, job),
    /duplicate key/,
  );

  const created = db.callsTo('insert', 'inventoryItems');
  assert.ok(
    created.length === 0,
    'recipe path should not create inventory items on miss',
  );
});

test('recipe: retrying over an existing row clears a stale failure and resolves inventory before saving', async () => {
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'select:recipes': [[{ id: 'rec-1' }]],
      'select:shops': [
        [{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }],
      ],
      'select:inventoryItems': [[{ id: 'inv-flour', name: 'Flour' }]],
      'insert:inventoryItems': [],
    },
    extractions: { recipe: RECIPE },
  });

  await processRecipe(deps, jobData, job);

  const claim = requireTestValue(
    db.callsTo('update', 'recipes').find((c) => c.set?.status === 'processing'),
  );
  assert.equal(
    requireTestValue(claim.set).errorMessage,
    null,
    'a retry must clear the previous failure',
  );

  const created = db.callsTo('insert', 'inventoryItems');
  assert.ok(
    created.length === 0,
    'the update path should not create inventory items on miss',
  );

  const done = requireTestValue(
    db.callsTo('update', 'recipes').find((c) => c.set?.status === 'unverified'),
  );
  assert.equal(
    requireTestValue(done.set).errorMessage,
    null,
    'a successful re-extraction clears the failure',
  );
});

// ---------------------------------------------------------------------------
// recordTerminalFailure
// ---------------------------------------------------------------------------

test('terminal failure: marks the receipt failed with a shop-safe message', async () => {
  const { db, deps, jobData } = groupedHarness();

  await recordTerminalFailure(
    deps,
    jobData,
    Object.assign(new Error('boom'), { status: 402 }),
  );

  const patch = requireTestValue(db.onlyCallTo('update', 'receipts').set);
  assert.equal(patch.status, 'failed');
  assert.match(String(patch.errorMessage), /no prepaid credit left/);
});

test('terminal failure: a private receipt error is replaced before persistence', async () => {
  const { db, deps, jobData } = groupedHarness();

  await recordTerminalFailure(
    deps,
    jobData,
    new Error('private-receipt-value'.repeat(500)),
  );

  const stored = String(
    requireTestValue(db.onlyCallTo('update', 'receipts').set).errorMessage,
  );
  assert.equal(stored, PROCESSING_FAILURE_MESSAGE);
});

test('terminal failure: a recipe job records failure on the recipe row', async () => {
  const { db, deps, jobData } = groupedHarness({ data: { kind: 'recipe' } });

  await recordTerminalFailure(deps, jobData, new Error('boom'));

  const call = db.onlyCallTo('update', 'recipes');
  assert.equal(requireTestValue(call.set).status, 'failed');
  assert.equal(
    requireTestValue(call.set).errorMessage,
    PROCESSING_FAILURE_MESSAGE,
  );
});

test('terminal failure: a private recipe error is replaced before persistence', async () => {
  const { db, deps, jobData } = groupedHarness({ data: { kind: 'recipe' } });

  await recordTerminalFailure(
    deps,
    jobData,
    new Error('private-recipe-value'.repeat(500)),
  );

  const stored = String(
    requireTestValue(db.onlyCallTo('update', 'recipes').set).errorMessage,
  );
  assert.equal(stored, PROCESSING_FAILURE_MESSAGE);
});

test('terminal failure: a failing update is swallowed so the job still reports its own error', async () => {
  const { db, deps, jobData } = groupedHarness();
  db.failOn('update', 'receipts', new Error('connection reset'));

  await recordTerminalFailure(deps, jobData, new Error('boom'));

  assert.equal(db.callsTo('update', 'receipts').length, 1);
});

// ---------------------------------------------------------------------------
// runJob
// ---------------------------------------------------------------------------

function groupedHarness(options: Parameters<typeof harness>[0] = {}): Harness {
  const h = harness(options);
  const id = h.jobData.uploadId;
  const documentId = h.jobData.documentId;
  const isReceipt = h.jobData.kind === 'receipt';
  const upload = {
    id,
    shopId: SHOP_ID,
    kind: h.jobData.kind,
    queuedAt: new Date(),
    processedAt: null,
    receiptId: isReceipt ? documentId : null,
    recipeId: isReceipt ? null : documentId,
    sources: h.jobData.sources,
  };
  for (let read = 0; read < 4; read++)
    h.db.prepend('select', 'mediaUploads', [upload]);
  const documentTable = isReceipt ? 'receipts' : 'recipes';
  h.db.prepend('select', documentTable, [{ id: documentId }]);
  if (!isReceipt) h.db.push('select', documentTable, [{ id: documentId }]);
  const hold = {
    id,
    leaseToken: h.jobData.quotaLeaseToken,
    leaseUntil: new Date(Date.now() + 60_000),
  };
  h.db
    .prepend('select', 'documentUsage', [hold])
    .prepend('select', 'documentUsage', [hold]);
  h.db.prepend('update', 'documentUsage', [{ id }]);
  return h;
}
test('runJob: retired order payloads stop before storage, extraction and failure settlement', async () => {
  const { db, deps, extracted, job, jobData } = harness();
  const retired = {
    ...jobData,
    kind: 'order',
    orderId: 'order-1',
    uploadId: 'retired-upload',
  };
  deps.getObjectBytes = () =>
    asyncTestResult(() => assert.fail('retired payload must not read storage'));
  job.getState = () =>
    asyncTestResult(() =>
      assert.fail('retired payload must not enter failure settlement'),
    );
  const expected = {
    name: 'UnrecoverableError',
    message: 'Order document processing has been retired',
  };

  await assert.rejects(() => runJob(retired, job, deps), expected);
  await assert.rejects(
    () => runJob({ ...retired, uploadId: undefined }, job, deps),
    expected,
  );
  await recordFinalJobFailure(
    deps,
    { data: retired, getState: job.getState },
    new UnrecoverableError(expected.message),
  );
  assert.deepEqual(db.calls, []);
  assert.deepEqual(extracted, []);
});

test('runJob: routes supported media kinds to their handlers', async () => {
  const recipeRun = groupedHarness({
    data: { kind: 'recipe' },
    extractions: { recipe: { ...RECIPE, ingredients: [] } },
  });
  const recipeExtractor = recipeRun.deps.extractRecipe;
  recipeRun.deps.extractRecipe = (...args) => {
    assert.equal(
      recipeRun.db.inTransaction,
      false,
      'Gemini runs outside the save transaction',
    );
    return recipeExtractor(...args);
  };
  await runJob(recipeRun.jobData, recipeRun.job, recipeRun.deps);
  assert.equal(
    recipeRun.db.callsTo('update', 'recipes').at(-1)?.inTransaction,
    true,
  );

  const invalidRecipe = groupedHarness({
    data: { kind: 'recipe' },
    extractions: { recipe: null },
  });
  await assert.rejects(
    () => runJob(invalidRecipe.jobData, invalidRecipe.job, invalidRecipe.deps),
    /recipe extraction/,
  );

  const receiptRun = groupedHarness({
    extractions: { receipt: receipt() },
  });
  const receiptExtractor = receiptRun.deps.extractReceipt;
  receiptRun.deps.extractReceipt = (...args) => {
    assert.equal(receiptRun.db.inTransaction, false);
    receiptRun.db.push('select', 'receipts', [
      {
        status: 'processing',
        processingStartedAt: receiptRun.db.callsTo('update', 'receipts')[0]?.set
          ?.processingStartedAt,
      },
    ]);
    return receiptExtractor(...args);
  };
  await runJob(receiptRun.jobData, receiptRun.job, receiptRun.deps);
  assert.equal(
    receiptRun.extracted.length,
    1,
    'receipt jobs call the receipt extractor',
  );
  assert.equal(
    receiptRun.db.callsTo('update', 'receipts').at(-1)?.set?.status,
    'unverified',
  );
});

test('runJob: unsupported kinds are rejected before processing', async () => {
  const { db, deps, job, jobData } = groupedHarness();
  for (const kind of ['invoice', 'product']) {
    await assert.rejects(() => runJob({ ...jobData, kind }, job, deps), {
      name: 'UnrecoverableError',
      message: `Unsupported job kind: ${kind}`,
    });
  }
  assert.deepEqual(db.calls, []);
});

test('runJob: a foreign source in the stored group fails before reading any source', async (t) => {
  const source = requireTestValue(harness().jobData.sources[0]);
  const { db, deps, job, jobData } = groupedHarness({
    data: {
      sources: [source, { ...source, storagePath: 'foreign-shop/receipt.jpg' }],
    },
  });
  deps.getObjectBytes = () =>
    asyncTestResult(() =>
      assert.fail('Validate all sources before downloading'),
    );
  const startedAt = Date.now();
  t.mock.method(Date, 'now', () => startedAt);
  db.push('select', 'receipts', [
    { status: 'processing', processingStartedAt: new Date(startedAt) },
  ]);

  await assert.rejects(() => runJob(jobData, job, deps), UnrecoverableError);
  assert.equal(db.callsTo('update', 'receipts').at(-1)?.set?.status, 'failed');
});

test('runJob: a permanent upstream failure stops retrying and records the receipt', async () => {
  const error = Object.assign(new Error('quota'), { status: 402 });
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = () =>
    asyncTestResult(() => {
      db.push('select', 'receipts', [
        {
          status: 'processing',
          processingStartedAt: db.callsTo('update', 'receipts')[0]?.set
            ?.processingStartedAt,
        },
      ]);
      throw error;
    });

  await assert.rejects(
    () => runJob(jobData, job, deps),
    (thrown: unknown) => {
      assert.ok(thrown instanceof UnrecoverableError, 'must not be retried');
      assert.match(thrown.message, /no prepaid credit left/);
      return true;
    },
  );

  // The final failure update is the last one (progress tracking happens first)
  const failureUpdate = requireTestValue(
    db.callsTo('update', 'receipts').pop(),
  );
  assert.equal(requireTestValue(failureUpdate.set).status, 'failed');
});

test('runJob: a transient failure retains its cause and records nothing', async () => {
  const error = new Error('ECONNRESET');
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = () =>
    asyncTestResult(() => {
      throw error;
    });

  await assert.rejects(
    () => runJob(jobData, job, deps),
    (thrown: unknown) => thrown instanceof Error && thrown.cause === error,
  );
  // Progress tracking updates happen before the failure, but no terminal failure is recorded
  assert.equal(
    db.callsTo('update', 'receipts').filter((c) => c.set?.status === 'failed')
      .length,
    0,
  );
});

test('runJob: a model-not-found 404 advances to the next model instead of killing the job', async () => {
  const error = Object.assign(
    new Error('models/x is not found for API version v1beta'),
    { status: 404 },
  );
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = () =>
    asyncTestResult(() => {
      throw error;
    });

  await assert.rejects(
    () => runJob(jobData, job, deps),
    (thrown: unknown) => thrown instanceof Error && thrown.cause === error,
  );
  // Progress tracking updates happen before the failure, but no terminal failure is recorded
  assert.equal(
    db.callsTo('update', 'receipts').filter((c) => c.set?.status === 'failed')
      .length,
    0,
  );
});

test('runJob: a permanent failure on a recipe job records failure on the recipe row', async () => {
  const { db, deps, job, jobData } = groupedHarness({
    data: { kind: 'recipe' },
  });
  deps.extractRecipe = () =>
    asyncTestResult(() => {
      db.prepend('select', 'recipes', [{ id: jobData.documentId }]);
      throw Object.assign(new Error('unauthorized'), { status: 401 });
    });

  await assert.rejects(() => runJob(jobData, job, deps), UnrecoverableError);
  // recordTerminalFailure is called and updates recipes table
  assert.equal(db.callsTo('update', 'recipes').at(-1)?.set?.status, 'failed');
});

test('recipe: preserves repeated linked lines before verification and skips supermarket search', async () => {
  const ingredients = [
    {
      extractedName: 'Raw flour',
      rawMaterialName: 'flour',
      quantity: 100,
      rawSrcUnit: 'g',
    },
    {
      extractedName: 'Raw flour',
      rawMaterialName: 'flour',
      quantity: 2,
      rawSrcUnit: 'kg',
    },
    {
      extractedName: 'Brand flour',
      rawMaterialName: 'missing',
      quantity: 3,
      rawSrcUnit: 'g',
    },
  ];
  const { db, deps, job, jobData } = recipeHarness({
    responses: {
      'select:inventoryItems': [
        [
          { id: 'inv-1', name: 'Brand flour', rawMaterialName: 'flour' },
          { id: 'inv-2', name: 'Raw flour', rawMaterialName: 'other' },
        ],
        [
          {
            id: 'inv-1',
            name: 'Brand flour',
            rawMaterialName: 'flour',
            baseUnit: 'g',
            cost: '0.01',
          },
        ],
      ],
    },
    extractions: {
      recipe: {
        ...RECIPE,
        ingredients: ingredients.map((line) => ({
          ...line,
          baseUnit: null,
          baseUnitAmount: null,
        })),
      },
    },
  });
  let searches = 0;
  deps.searchProductForCountry = () => () =>
    asyncTestResult(() => {
      searches++;
      return [];
    });
  await processRecipe(deps, jobData, job);
  const bill = insertedRows(
    db.onlyCallTo('insert', 'recipeIngredients').values,
  );
  assert.deepEqual(
    bill.map((line) => readTestResponseField(line, 'inventoryItemId')),
    ['inv-1', 'inv-1', 'inv-1'],
  );
  assert.deepEqual(
    bill.map((line) => readTestResponseField(line, 'quantity')),
    ['100.000', '2.000', '3.000'],
  );
  assert.deepEqual(
    bill.map((line) => readTestResponseField(line, 'baseUnitAmount')),
    ['100.000', '2000.000', '3.000'],
  );
  assert.deepEqual(
    bill.map((line) => readTestResponseField(line, 'extractedName')),
    ingredients.map((line) => line.extractedName),
  );
  assert.equal(
    db.onlyCallTo('insert', 'recipeIngredients').inTransaction,
    true,
  );
  assert.equal(searches, 0);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
  assert.equal(db.callsTo('update', 'inventoryItems').length, 0);
  assert.equal(db.callsTo('select', 'ingredientConversions').length, 0);
  const recipeWrite = db.callsTo('update', 'recipes').at(-1)?.set;
  assert.equal(recipeWrite?.status, 'unverified');
});

test('worker sweeps suppress empty successes, attribute partial failures, and avoid fabricated billing work', async (t) => {
  const captured: Array<{
    event: Record<string, unknown>;
    context: Record<string, unknown> | undefined;
  }> = [];
  const childStub = new LoggerImpl(
    {
      write: () => undefined,
    },
    {
      service: 'neuton-worker',
      environment: 'test',
      version: 'dev',
      entryPoint: 'scheduler',
    },
    'debug',
  );
  t.mock.method(
    childStub,
    'event',
    (event: Record<string, unknown>, context?: Record<string, unknown>) => {
      captured.push({ event, context });
    },
  );
  t.mock.method(workerLogger, 'child', () => childStub);

  // 1. Idle empty worker sweep emits nothing
  const empty = await runWorkerSweep({
    releaseAbandoned: () => Promise.resolve([]),
    reportSignals: () => Promise.resolve(undefined),
    recoverExpired: () =>
      Promise.resolve({ recoveredCount: 0, deferredCount: 0, failedCount: 0 }),
  });
  assert.equal(empty.emitted, false);
  assert.equal(captured.length, 0);

  // 2. Disabled billing readers produce no fabricated work
  const disabledBilling = await runBillingSweep([]);
  assert.equal(disabledBilling, undefined);
  assert.equal(captured.length, 0);

  // 3. Partial failure in worker sweep emits degraded summary with runId, counts, and failed stage
  const degraded = await runWorkerSweep({
    releaseAbandoned: () =>
      Promise.resolve([{ document_id: 'a' }, { document_id: 'b' }]),
    reportSignals: () => Promise.resolve(undefined),
    recoverExpired: () =>
      Promise.resolve({ recoveredCount: 0, deferredCount: 0, failedCount: 1 }),
  });
  assert.equal(degraded.emitted, true);
  assert.equal(degraded.outcome, 'degraded');
  assert.equal(captured.length, 1);
  const [workerSummary] = captured;
  assert.ok(workerSummary);
  assert.equal(workerSummary.event.event, 'scheduled_run_completed');
  assert.equal(workerSummary.event.operation, 'worker.cleanup');
  assert.equal(workerSummary.event.outcome, 'degraded');
  assert.equal(workerSummary.event.stage, 'worker.cleanup');
  assert.equal(workerSummary.event.processedCount, 2);
  assert.equal(workerSummary.event.failedCount, 1);
  assert.equal(workerSummary.context?.runId, degraded.runId);

  // 4. Partial failure in billing sweep emits degraded summary with bounded counts and stage
  captured.length = 0;
  let called = false;
  const billingDegraded = await runBillingSweep([
    {
      processEvent: () => {
        if (called) return Promise.resolve(false);
        called = true;
        return Promise.resolve(true);
      },
      reconcileDue: () =>
        Promise.resolve({ processedCount: 0, failedCount: 1 }),
    },
  ]);
  assert.ok(billingDegraded);
  assert.equal(billingDegraded.emitted, true);
  assert.equal(billingDegraded.outcome, 'degraded');
  assert.equal(captured.length, 1);
  const [billingSummary] = captured;
  assert.ok(billingSummary);
  assert.equal(billingSummary.event.operation, 'billing.reconcile');
  assert.equal(billingSummary.event.stage, 'billing.reconcile');
  assert.equal(billingSummary.event.processedCount, 1);
  assert.equal(billingSummary.event.failedCount, 1);
});

test('runJob: rejects mismatched or polyglot magic bytes before calling Gemini', async () => {
  const html = new TextEncoder().encode('<html>not a jpeg</html>');
  const source = requireTestValue(harness().jobData.sources[0]);
  const { deps, job, jobData } = groupedHarness({
    data: {
      sources: [{ ...source, byteSize: html.byteLength }],
    },
  });
  let geminiCalled = false;
  deps.getObjectBytes = () => Promise.resolve(html);
  deps.extractReceipt = () => {
    geminiCalled = true;
    return Promise.resolve(receipt());
  };

  await assert.rejects(() => runJob(jobData, job, deps), UnrecoverableError);
  assert.equal(geminiCalled, false);
});
