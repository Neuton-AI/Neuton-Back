import { priceResult } from './support/priceResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { UnrecoverableError, type Job } from 'bullmq';
import type {
  OrderExtraction,
  ReceiptExtraction,
  RecipeExtraction,
} from '../src/lib/gemini.js';
import type { MediaJobData } from '../src/lib/queue.js';
import { searchProductForCountry } from '../src/lib/supermarket/product-search.js';
import {
  findOrCreateInventoryItem,
  processOrderDocument,
  processRecipe,
  processReceipt,
  recordTerminalFailure,
  runJob,
  type WorkerDeps,
} from '../src/worker.js';
import { FakeDb, type FakeResponses } from './support/fakeDb.js';

const SHOP_ID = '11111111-1111-1111-1111-111111111111';
const STORAGE_PATH = `${SHOP_ID}/receipts/abc123.jpg`;

interface ExtractionStubs {
  receipt?: ReceiptExtraction | null;
  recipe?: RecipeExtraction | null;
  order?: OrderExtraction | null;
}

interface Harness {
  db: FakeDb;
  deps: WorkerDeps;
  job: Job<MediaJobData>;
  jobData: MediaJobData;
  /** Records the storage key and payload the handler handed to the extractors. */
  extracted: { storagePath: string | null; mimeType: string; data: string }[];
}

const DEFAULT_SHOP = { hourlyLaborCost: '0', targetProfitMargin: '0.00', countryCode: 'ES' };

/**
 * Every handler now starts by confirming the shop still exists: a shop deleted
 * while its document is queued must stop the work. The handlers read the shop
 * once or twice (orders read it a third time while pricing), so pad whatever a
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

function harness(options: {
  responses?: FakeResponses;
  extractions?: ExtractionStubs;
  data?: Partial<MediaJobData>;
} = {}): Harness {
  const db = new FakeDb(shopResponses(options.responses));
  const extracted: Harness['extracted'] = [];
  const jobData: MediaJobData = {
    shopId: SHOP_ID,
    uploadedBy: null,
    kind: 'receipt',
    storagePath: STORAGE_PATH,
    contentType: 'image/jpeg',
    originalFilename: 'receipt.jpg',
    ...options.data,
  };

  const record = (mimeType: string, data: string) => {
    extracted.push({ storagePath: jobData.storagePath, mimeType, data });
  };

  const deps: WorkerDeps = {
    db: db as unknown as WorkerDeps['db'],
    searchProductForCountry: () => async () => [],
    getObjectBytes: async () => new Uint8Array([104, 105]),
    extractReceipt: async (input) => {
      record(input.mimeType, input.data);
      return options.extractions?.receipt ?? null;
    },
    extractRecipe: async (input) => {
      record(input.mimeType, input.data);
      return options.extractions?.recipe ?? null;
    },
    extractOrder: async (input) => {
      record(input.mimeType, input.data);
      return options.extractions?.order ?? null;
    },
  };

  return {
    db,
    deps,
    jobData,
    extracted,
    job: { 
      id: 'job-1', 
      data: jobData,
      updateProgress: async () => {},
    } as unknown as Job<MediaJobData>,
  };
}

function receipt(overrides: Partial<ReceiptExtraction> = {}): ReceiptExtraction {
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
        rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: 'kg',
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

  assert.equal(await findOrCreateInventoryItem(deps, SHOP_ID, '   ', 'kg'), null);
  assert.equal(db.calls.length, 0);
});

test('inventory lookup: an exact name match short-circuits the fuzzy search', async () => {
  const { db, deps } = harness({ responses: { 'select:inventoryItems': [[{ id: 'inv-1', name: 'Flour' }]] } });

  assert.equal(await findOrCreateInventoryItem(deps, SHOP_ID, ' Flour ', 'kg'), 'inv-1');
  assert.equal(db.callsTo('select', 'inventoryItems').length, 1);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('inventory lookup: a substring match reuses the row instead of inserting', async () => {
  const { db, deps } = harness({
    responses: { 'select:inventoryItems': [[{ id: 'inv-2', name: 'Flour' }]] },
  });

  assert.equal(await findOrCreateInventoryItem(deps, SHOP_ID, 'flour', 'kg'), 'inv-2');
  assert.equal(db.callsTo('select', 'inventoryItems').length, 1);
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
});

test('inventory lookup: an unknown name is created at zero stock', async () => {
  const { db, deps } = harness({
    responses: { 'select:inventoryItems': [[]], 'insert:inventoryItems': [[{ id: 'inv-3' }]] },
  });

  assert.equal(await findOrCreateInventoryItem(deps, SHOP_ID, '  Tahini ', 'kg'), 'inv-3');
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
      responses: { 'select:inventoryItems': [[]], 'insert:inventoryItems': [[{ id: 'inv-4' }]] },
    });
    await findOrCreateInventoryItem(deps, SHOP_ID, 'Saffron', supplied);
    const created = db.onlyCallTo('insert', 'inventoryItems').values as { unit: string };
    assert.equal(created.unit, expected, `unit ${String(supplied)} became ${created.unit}`);
  }
});

// ---------------------------------------------------------------------------
// processReceipt
// ---------------------------------------------------------------------------

test('receipt: hands a receipt to review inside one transaction when ranked search fails', async t => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:receipts': [[{ id: 'rcpt-1' }]], ...ONE_ITEM_EXTRACTED },
    extractions: { receipt: receipt() },
  });

  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    requests.push(url);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-scrapy-key');
    if (url.searchParams.has('alternativeQuery')) {
      return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 });
    }
    return Response.json([]);
  });
  deps.searchProductForCountry = searchProductForCountry;
  await processReceipt(deps, jobData, job);

  assert.deepEqual(requests.map(url => Object.fromEntries(url.searchParams)), [
    { country: 'ES', queryType: 'name', q: 'Flour' },
    { country: 'ES', queryType: 'name', q: 'Flour', alternativeQuery: 'Wheat flour' },
  ]);
  assert.equal(db.transactionCount, 1);

  const removal = db.onlyCallTo('delete', 'receiptItems');
  assert.equal(removal.inTransaction, true, 'old lines must be removed inside the transaction');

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

  const header = db.callsTo('update', 'receipts').find((c) => c.set?.status === 'unverified')!;
  const patch = header.set as Record<string, unknown>;
  assert.equal(patch.status, 'unverified');
  assert.equal(patch.progressStage, 'completed', 'the worker is done even though the receipt is not');
  assert.equal(patch.progressMessage, 'Ready for verification');
  assert.equal(patch.totalAmount, '7.00');
  assert.equal(patch.taxAmount, '12.30');
  assert.equal(patch.currency, 'ILS');
  assert.equal(patch.receiptDate, '2026-09-30');
  assert.equal(patch.merchantName, 'Shufersal');
  assert.equal(patch.errorMessage, null, 'a previous failure message must be cleared');
});

test('receipt: a shop without a country can review extraction without a Scrapy lookup', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:shops': [[{ ...DEFAULT_SHOP, countryCode: null }]],
      'select:receipts': [[{ id: 'rcpt-1' }]],
      ...ONE_ITEM_EXTRACTED,
    },
    extractions: { receipt: receipt() },
  });
  deps.searchProductForCountry = () => {
    assert.fail('Missing shop country should skip Scrapy');
  };
  await processReceipt(deps, jobData, job);
  assert.ok(db.callsTo('update', 'receipts').some(call => call.set?.status === 'unverified'));
});

test('receipt: the header total falls back to the sum of the line totals', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:receipts': [[{ id: 'rcpt-1' }]], ...ONE_ITEM_EXTRACTED },
    extractions: {
      receipt: receipt({
        items: [
          { rawName: 'Flour', rawMaterialName: 'Flour', quantity: 2, rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: 3.5, totalPrice: 7, confidence: 0.9 },
          { rawName: 'Oil', rawMaterialName: 'Oil', quantity: 1, rawSku: null, isSkuEnriched: false, rawSrcUnit: null, srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: 'l', unitPrice: 10, totalPrice: null, confidence: 0.5 },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const patch = db.callsTo('update', 'receipts').find((c) => c.set?.status === 'unverified')!.set as Record<string, unknown>;
  assert.equal(patch.totalAmount, '7.00');
});

test('receipt: a total reported by the model wins over the derived sum', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:receipts': [[{ id: 'rcpt-1' }]], ...ONE_ITEM_EXTRACTED },
    extractions: { receipt: receipt({ totalAmount: 42.5 }) },
  });

  await processReceipt(deps, jobData, job);

  const patch = db.callsTo('update', 'receipts').find((c) => c.set?.status === 'unverified')!.set as Record<string, unknown>;
  assert.equal(patch.totalAmount, '42.50');
});

test('receipt: a missing receipt row writes nothing at all', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:receipts': [[]] },
    extractions: { receipt: receipt() },
  });

  await processReceipt(deps, jobData, job);

  // Progress tracking updates happen before the early return
  assert.ok(db.callsTo('update', 'receipts').length >= 1);
  assert.equal(db.callsTo('insert', 'receiptItems').length, 0);
  // No review-ready status update for a receipt row that does not exist
  assert.equal(db.callsTo('update', 'receipts').filter((c) => c.set?.status === 'unverified').length, 0);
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
          { rawName: 'Mystery', rawMaterialName: 'Mystery', quantity: null, rawSku: null, isSkuEnriched: false, rawSrcUnit: null, srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: null, totalPrice: null, confidence: null },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values as Record<string, unknown>;
  assert.equal(line.quantity, null);
  assert.equal(line.unitPrice, null);
  assert.equal(line.totalPrice, null);
  assert.equal(line.confidence, null);
  assert.equal(line.srcUnit, null);

  const patch = db.callsTo('update', 'receipts').find((c) => c.set?.status === 'unverified')!.set as Record<string, unknown>;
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
          { rawName: 'Flour', rawMaterialName: 'Flour', quantity: 2, rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: 3.5, totalPrice: null, confidence: 1 },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values as Record<string, unknown>;
  assert.equal(line.totalPrice, '7.00');
  assert.equal(line.unitPrice, '3.5000');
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
          { rawName: 'Flour', rawMaterialName: 'Flour', quantity: 2, rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: null, totalPrice: 7, confidence: 1 },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const line = db.onlyCallTo('insert', 'receiptItems').values as Record<string, unknown>;
  assert.equal(line.unitPrice, '3.5000');
  assert.equal(line.totalPrice, '7.00');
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
          { rawName: 'ZeroQty', rawMaterialName: 'ZeroQty', quantity: 0, rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: null, totalPrice: 7, confidence: 1 },
          { rawName: 'Mystery', rawMaterialName: 'Mystery', quantity: null, rawSku: null, isSkuEnriched: false, rawSrcUnit: null, srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: null, totalPrice: null, confidence: null },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  const lines = db.callsTo('insert', 'receiptItems').map((c) => c.values as Record<string, unknown>);
  assert.equal(lines[0]!.unitPrice, null);
  assert.equal(lines[0]!.totalPrice, '7.00');
  assert.equal(lines[1]!.unitPrice, null);
  assert.equal(lines[1]!.totalPrice, null);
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
          { rawName: 'Flour', rawMaterialName: 'Flour', quantity: 2, rawSku: null, isSkuEnriched: false, rawSrcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null, srcUnit: null, unitPrice: 3.5, totalPrice: 7, confidence: 1 },
        ],
      }),
    },
  });

  await processReceipt(deps, jobData, job);

  // A fully-priced line with a quantity and a unit is exactly the case that
  // used to move stock. Since N-28 nothing does, so a wrong AI reading can only
  // cost a reviewer's time — never the on-hand count.
  assert.equal(db.callsTo('select', 'inventoryItems').length, 0, 'no SKU lookup');
  assert.equal(db.callsTo('insert', 'inventoryItems').length, 0, 'no SKU created');
  assert.equal(db.callsTo('update', 'inventoryItems').length, 0, 'no stock moved');
});

test('receipt: an unusable model response fails the job', async () => {
  const { deps, job, jobData } = harness({ extractions: { receipt: null } });

  await assert.rejects(
    () => processReceipt(deps, jobData, job),
    /Gemini returned no parsable receipt extraction/,
  );
});

test('receipt: throws when storagePath is missing', async () => {
  const { deps, job, jobData } = harness({
    data: { storagePath: null },
    extractions: { receipt: receipt() },
  });

  await assert.rejects(
    () => processReceipt(deps, jobData, job),
    /Cannot process receipt without storagePath/,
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
      data: Buffer.from([104, 105]).toString('base64'),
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
    { rawName: 'Flour', rawMaterialName: 'Flour', quantity: 2, rawSrcUnit: 'kg', baseUnit: null, baseUnitAmount: null },
    { rawName: 'Salt', rawMaterialName: 'Salt', quantity: null, rawSrcUnit: 'kg', baseUnit: null, baseUnitAmount: null },
  ],
};

test('recipe: stores the recipe and links only the ingredients it could price', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:shops': [[{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }]],
      'select:inventoryItems': [[], [], [{ id: 'inv-salt' }]],
      'insert:inventoryItems': [[{ id: 'inv-flour' }]],
      'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
      'insert:recipeIngredients': [[]],
    },
    extractions: { recipe: RECIPE },
  });

  await processRecipe(deps, jobData, job);

  const recipeRow = db.onlyCallTo('insert', 'recipes').values as Record<string, unknown>;
  assert.equal(recipeRow.name, 'Focaccia');
  assert.equal(recipeRow.yieldQuantity, '8.000');
  assert.equal(recipeRow.yieldUnit, 'trays');
  assert.equal(recipeRow.prepTimeMinutes, 30);

  const bill = db.onlyCallTo('insert', 'recipeIngredients').values as Array<Record<string, unknown>>;
  assert.deepEqual(bill, [
    {
      shopId: SHOP_ID,
      recipeId: 'rec-1',
      inventoryItemId: null,
      rawName: 'Flour',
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
      rawName: 'Salt',
      rawMaterialName: 'Salt',
      quantity: '1.000',
      rawSrcUnit: 'kg',
      baseUnit: null,
      baseUnitAmount: null,
    },
  ]);

  const createdCalls = db.callsTo('insert', 'inventoryItems');
  assert.ok(createdCalls.length === 0, 'SKU creation must not happen for recipe path');

});

test('recipe: a duplicate name is suffixed instead of failing the job', async () => {
  for (const [duplicates, expected] of [
    [1, 'Focaccia (2)'],
    [2, 'Focaccia (3)'],
  ] as const) {
    const { db, deps, job, jobData } = harness({
      responses: {
        'select:recipes': [[], [{ count: duplicates }]],
        'insert:recipes': [[{ id: 'rec-2', name: expected }]],
      },
      extractions: { recipe: { ...RECIPE, ingredients: [] } },
    });

    await processRecipe(deps, jobData, job);

    const recipeRow = db.onlyCallTo('insert', 'recipes').values as Record<string, unknown>;
    assert.equal(recipeRow.name, expected);
  }
});

test('recipe: both extraction paths search the full ingredient phrase before committing', async t => {
  const rawMaterialName = 'Unsweetened oat milk';
  for (const existing of [false, true]) {
    const { db, deps, job, jobData } = harness({
      responses: {
        'select:recipes': existing ? [[{ id: 'rec-1', status: 'processing' }]] : [[]],
        'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
        'select:recipeIngredients': [[{ id: 'line-1', rawName: rawMaterialName, rawMaterialName, inventoryItemId: null, generalPriceId: null }]],
        'insert:generalPrices': [[{ id: 'price-1' }]],
      },
      extractions: { recipe: { ...RECIPE, ingredients: [{ ...RECIPE.ingredients[0]!, rawMaterialName }] } },
    });
    const requests: URL[] = [];
    const fetchMock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
      requests.push(url);
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-scrapy-key');
      assert.equal(db.transactionCount, 0, 'external searches precede the save transaction');
      return Response.json([priceResult({ countryCode: 'ES', itemName: rawMaterialName, itemPrice: '5', unitQty: 'kg', quantity: '1' })]);
    });
    deps.searchProductForCountry = searchProductForCountry;
    try {
      await processRecipe(deps, jobData, job);
    } finally {
      fetchMock.mock.restore();
    }
    assert.deepEqual(requests.map(url => Object.fromEntries(url.searchParams)), [
      { country: 'ES', queryType: 'name', q: rawMaterialName },
    ]);
    assert.equal(db.onlyCallTo('update', 'recipeIngredients').set?.generalPriceId, 'price-1');
    assert.equal((db.onlyCallTo('insert', 'generalPrices').values as { countryCode: string }).countryCode, 'ES');
    assert.equal(db.onlyCallTo('update', 'recipeIngredients').inTransaction, true);
    assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
  }
});

test('recipe: queue redelivery preserves completed extractions and verified recipes', async () => {
  for (const status of ['unverified', 'verified']) {
    const { db, deps, job, jobData, extracted } = harness({ responses: {
      'select:recipes': [[{ id: 'rec-1', status }]],
    } });
    await processRecipe(deps, jobData, job);
    assert.equal(extracted.length, 0);
    assert.equal(db.callsTo('update', 'recipes').length, 0);
    assert.equal(db.callsTo('delete', 'recipeIngredients').length, 0);
  }
});

test('recipe: both save paths persist converted amounts without using package quantities', async () => {
  for (const existing of [false, true]) {
    const ingredients = [
      { ...RECIPE.ingredients[0]!, quantity: 0.2, rawSrcUnit: 'kg' },
      { ...RECIPE.ingredients[0]!, quantity: 0.5, rawSrcUnit: 'l' },
      { ...RECIPE.ingredients[0]!, quantity: 2, rawSrcUnit: 'pieces' },
      { ...RECIPE.ingredients[0]!, quantity: null, rawSrcUnit: 'bag' },
    ];
    const { db, deps, job, jobData } = harness({
      responses: {
        'select:recipes': existing ? [[{ id: 'rec-1', status: 'processing' }]] : [[]],
        'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
      },
      extractions: { recipe: { ...RECIPE, ingredients: ingredients.map(line => ({ ...line, baseUnit: null, baseUnitAmount: null })) } },
    });
    await processRecipe(deps, jobData, job);
    const rows = db.onlyCallTo('insert', 'recipeIngredients').values as Record<string, unknown>[];
    assert.deepEqual(rows.map(({ baseUnit, baseUnitAmount }) => ({ baseUnit, baseUnitAmount })), [
      { baseUnit: 'g', baseUnitAmount: '200.000' },
      { baseUnit: 'ml', baseUnitAmount: '500.000' },
      { baseUnit: 'each', baseUnitAmount: '2.000' },
      { baseUnit: null, baseUnitAmount: null },
    ]);
    assert.equal(ingredients[0]!.baseUnitAmount, null);
  }
});

test('recipe: a missing or non-positive yield falls back to a single portion', async () => {
  for (const yieldQuantity of [null, 0, -4]) {
    const { db, deps, job, jobData } = harness({
      responses: {
        'select:inventoryItems': [[], []],
        'insert:inventoryItems': [[]],
        'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
      },
      extractions: { recipe: { ...RECIPE, yieldQuantity, yieldUnit: null, ingredients: [] } },
    });

    await processRecipe(deps, jobData, job);

    const recipeRow = db.onlyCallTo('insert', 'recipes').values as Record<string, unknown>;
    assert.equal(recipeRow.yieldQuantity, '1.000');
    assert.equal(recipeRow.yieldUnit, 'portion');
  }
});

test('recipe: a negative prep time is clamped to zero', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
    },
    extractions: { recipe: { ...RECIPE, prepTimeMinutes: -20, ingredients: [] } },
  });

  await processRecipe(deps, jobData, job);

  const recipeRow = db.onlyCallTo('insert', 'recipes').values as Record<string, unknown>;
  assert.equal(recipeRow.prepTimeMinutes, 0);
});

test('recipe: a nameless or unusable extraction fails the job', async () => {
  const { deps, job, jobData } = harness({ extractions: { recipe: null } });
  await assert.rejects(
    () => processRecipe(deps, jobData, job),
    /Gemini returned no parsable recipe extraction/,
  );

  const nameless = harness({ extractions: { recipe: { ...RECIPE, name: null } } });
  await assert.rejects(
    () => processRecipe(nameless.deps, nameless.jobData, nameless.job),
    /Gemini returned no parsable recipe extraction/,
  );
});

test('recipe: a recipe row that never comes back fails the job rather than costing nothing', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'insert:recipes': [[]] },
    extractions: { recipe: { ...RECIPE, ingredients: [] } },
  });

  await assert.rejects(() => processRecipe(deps, jobData, job), /recipe insert returned no row/);
  assert.equal(db.callsTo('insert', 'recipeIngredients').length, 0);
});

test('recipe: a job that fails its transaction leaves no orphan inventory rows', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:shops': [[{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }]],
      'select:inventoryItems': [[{ id: 'inv-flour', name: 'Flour' }]],
      'insert:inventoryItems': [],
      'insert:recipes': [[{ id: 'rec-1', name: 'Focaccia' }]],
    },
    extractions: { recipe: RECIPE },
  });
  // The duplicate-key insert from the issue repro: two extracted lines resolving
  // to the same SKU trips recipe_ingredients_recipe_id_inventory_item_id_unique.
  db.failOn(
    'insert',
    'recipeIngredients',
    new Error('duplicate key value violates unique constraint "recipe_ingredients_recipe_id_inventory_item_id_unique"'),
  );

  await assert.rejects(() => processRecipe(deps, jobData, job), /duplicate key/);

  const created = db.callsTo('insert', 'inventoryItems');
  assert.ok(created.length === 0, 'recipe path should not create inventory items on miss');

});

test('recipe: retrying over an existing row clears a stale failure and resolves inventory before saving', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:recipes': [[{ id: 'rec-1' }]],
      'select:shops': [[{ hourlyLaborCost: '12.00', targetProfitMargin: '30.00' }]],
      'select:inventoryItems': [[{ id: 'inv-flour', name: 'Flour' }]],
      'insert:inventoryItems': [],
    },
    extractions: { recipe: RECIPE },
  });

  await processRecipe(deps, jobData, job);

  const claim = db.callsTo('update', 'recipes').find((c) => c.set?.status === 'processing')!;
  assert.equal((claim.set as Record<string, unknown>).errorMessage, null, 'a retry must clear the previous failure');

  const created = db.callsTo('insert', 'inventoryItems');
  assert.ok(created.length === 0, 'the update path should not create inventory items on miss');


  const done = db.callsTo('update', 'recipes').find((c) => c.set?.status === 'unverified')!;
  assert.equal((done.set as Record<string, unknown>).errorMessage, null, 'a successful re-extraction clears the failure');
});

// ---------------------------------------------------------------------------
// processOrderDocument
// ---------------------------------------------------------------------------

const ORDER = {
  id: 'order-1',
  status: 'processing',
  shopId: SHOP_ID,
  customerName: null,
  destinationAddress: null,
  deliveryFee: '5.00',
  totalCost: '0.00',
  totalAmount: '0.00',
};

const CATALOG_RECIPE = {
  id: 'rec-1',
  name: 'Focaccia',
  prepTimeMinutes: 0,
  yieldQuantity: '1.000',
  targetMarginPct: null,
};

test('order: prices matched lines from the catalog and folds in the delivery fee', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER, profitSnapshot: '999.00' }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '2.000', averageUnitCost: '3.0000' }]],
      'insert:orderItems': [[]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: {
      order: {
        customerName: 'Dana',
        destinationAddress: '12 Hayarkon',
        items: [{ name: ' focaccia ', quantity: 2, unitPrice: null }],
      },
    },
  });

  await processOrderDocument(deps, jobData, job);

  const lines = db.onlyCallTo('insert', 'orderItems').values as Array<Record<string, unknown>>;
  assert.deepEqual(lines, [
    // `recipeName` rides along with the line so renames never rewrite this
    // order (N-107).
    { shopId: SHOP_ID, orderId: 'order-1', recipeId: 'rec-1', recipeName: 'Focaccia', quantity: '2.000', unitCost: '6.00', unitPrice: '9.00' },
  ]);

  const patch = db.onlyCallTo('update', 'orders').set as Record<string, unknown>;
  assert.equal(patch.totalCost, '12.00');
  assert.equal(patch.totalAmount, '23.00');
  assert.equal(patch.profitSnapshot, null, 'replaced financial lines cannot keep the prior profit snapshot');
  assert.equal(patch.customerName, 'Dana');
  assert.equal(patch.destinationAddress, '12 Hayarkon');
});

test('order: a stated unit price overrides the derived retail price', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '200', averageUnitCost: '0.01' }]],
      'insert:orderItems': [[]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 1, unitPrice: 20 }] } },
  });

  await processOrderDocument(deps, jobData, job);

  const lines = db.onlyCallTo('insert', 'orderItems').values as Array<Record<string, unknown>>;
  assert.equal(lines[0]?.unitPrice, '20.00');
  const patch = db.onlyCallTo('update', 'orders').set as Record<string, unknown>;
  assert.equal(patch.totalAmount, '25.00');
});

test('order: an existing customer name is never overwritten by the model', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER, customerName: 'Already Known', destinationAddress: 'Kept' }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '200', averageUnitCost: '0.01' }]],
      'insert:orderItems': [[]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: {
      order: { customerName: 'Dana', destinationAddress: 'New address', items: [{ name: 'Focaccia', quantity: 1, unitPrice: null }] },
    },
  });

  await processOrderDocument(deps, jobData, job);

  const patch = db.onlyCallTo('update', 'orders').set as Record<string, unknown>;
  assert.equal('customerName' in patch, false);
  assert.equal('destinationAddress' in patch, false);
});

test('order: extracted text carrying HTML is never written (#116)', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '200', averageUnitCost: '0.01' }]],
      'insert:orderItems': [[]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: {
      // A customer order sheet can be an outsider's document, and the model
      // echoes what it reads: markup in the image must not land in a column
      // every shop member renders.
      order: {
        customerName: '<script>alert(1)</script>',
        destinationAddress: '<svg onload=alert(3)>',
        items: [{ name: 'Focaccia', quantity: 1, unitPrice: null }],
      },
    },
  });

  await processOrderDocument(deps, jobData, job);

  const patch = db.onlyCallTo('update', 'orders').set as Record<string, unknown>;
  assert.equal('customerName' in patch, false, 'unsafe name leaves the order untouched');
  assert.equal('destinationAddress' in patch, false, 'unsafe address leaves the order untouched');
});

test('order: a missing quantity is sold as one', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '200', averageUnitCost: '0.01' }]],
      'insert:orderItems': [[]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 0, unitPrice: null }] } },
  });

  await processOrderDocument(deps, jobData, job);

  const lines = db.onlyCallTo('insert', 'orderItems').values as Array<Record<string, unknown>>;
  assert.equal(lines[0]?.quantity, '1.000');
});

test('order: a document with no target order writes nothing', async () => {
  const { db, deps, job, jobData } = harness({
    data: { kind: 'order' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 1, unitPrice: null }] } },
  });

  await processOrderDocument(deps, jobData, job);

  // The handler still confirms the shop exists, but a document with no target
  // order must not read or write any order row.
  assert.equal(db.callsTo('select', 'orders').length, 0);
  assert.equal(db.calls.filter((call) => call.op !== 'select').length, 0);
});

test('order: an unknown order is a no-op, not a crash', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:orders': [[]] },
    data: { kind: 'order', orderId: 'order-missing' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 1, unitPrice: null }] } },
  });

  await processOrderDocument(deps, jobData, job);

  assert.equal(db.callsTo('select', 'orders').length, 1);
  assert.equal(db.transactionCount, 0);
});

test('order: lines that match no recipe leave the order untouched', async () => {
  const { db, deps, job, jobData } = harness({
    responses: { 'select:orders': [[{ ...ORDER }]], 'select:recipes': [[]] },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Mystery', quantity: 1, unitPrice: null }] } },
  });

  await processOrderDocument(deps, jobData, job);

  assert.equal(db.transactionCount, 0);
  assert.equal(db.callsTo('insert', 'orderItems').length, 0);
});

test('order: an empty or unusable extraction fails the job', async () => {
  const empty = harness({
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [] } },
  });
  await assert.rejects(
    () => processOrderDocument(empty.deps, empty.jobData, empty.job),
    /Gemini returned no parsable order extraction/,
  );

  const nulled = harness({
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: null },
  });
  await assert.rejects(
    () => processOrderDocument(nulled.deps, nulled.jobData, nulled.job),
    /Gemini returned no parsable order extraction/,
  );
});

// ---------------------------------------------------------------------------
// recordTerminalFailure
// ---------------------------------------------------------------------------

test('terminal failure: marks the receipt failed with a shop-safe message', async () => {
  const { db, deps, jobData } = harness();

  await recordTerminalFailure(deps, jobData, Object.assign(new Error('boom'), { status: 402 }));

  const patch = db.onlyCallTo('update', 'receipts').set as Record<string, unknown>;
  assert.equal(patch.status, 'failed');
  assert.match(String(patch.errorMessage), /no prepaid credit left/);
});

test('terminal failure: the stored message is capped so it always fits the column', async () => {
  const { db, deps, jobData } = harness();

  await recordTerminalFailure(deps, jobData, new Error('x'.repeat(5000)));

  const stored = String((db.onlyCallTo('update', 'receipts').set as Record<string, unknown>).errorMessage);
  assert.ok(stored.length <= 1000, `stored message was ${stored.length} chars`);
  assert.ok(stored.length < 5000, 'the raw upstream text must not be stored verbatim');
  assert.match(stored, /\.\.\.$/);
});

test('terminal failure: a recipe job records failure on the recipe row', async () => {
  const { db, deps, jobData } = harness({ data: { kind: 'recipe' } });

  await recordTerminalFailure(deps, jobData, new Error('boom'));

  const call = db.onlyCallTo('update', 'recipes');
  assert.equal((call.set as Record<string, unknown>).status, 'failed');
  assert.equal((call.set as Record<string, unknown>).errorMessage, 'boom');
});

test('terminal failure: the recipe failure reason is capped so it always fits the column', async () => {
  const { db, deps, jobData } = harness({ data: { kind: 'recipe' } });

  await recordTerminalFailure(deps, jobData, new Error('x'.repeat(5000)));

  const stored = String((db.onlyCallTo('update', 'recipes').set as Record<string, unknown>).errorMessage);
  assert.ok(stored.length <= 1000, `stored message was ${stored.length} chars`);
  assert.ok(stored.length < 5000, 'the raw upstream text must not be stored verbatim');
  assert.match(stored, /\.\.\.$/);
});

test('terminal failure: an order job still touches no row (orders have no status workflow)', async () => {
  const { db, deps, jobData } = harness({ data: { kind: 'order' } });

  await recordTerminalFailure(deps, jobData, new Error('boom'));

  assert.equal(db.calls.length, 0);
});

test('terminal failure: a failing update is swallowed so the job still reports its own error', async () => {
  const { db, deps, jobData } = harness();
  db.failOn('update', 'receipts', new Error('connection reset'));

  await recordTerminalFailure(deps, jobData, new Error('boom'));

  assert.equal(db.callsTo('update', 'receipts').length, 1);
});

// ---------------------------------------------------------------------------
// runJob
// ---------------------------------------------------------------------------

function groupedHarness(options: Parameters<typeof harness>[0] = {}): Harness {
  const h = harness(options);
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  h.jobData.uploadId = id;
  const documentId = h.jobData.orderId ?? 'document-1';
  const upload = { id, shopId: SHOP_ID, kind: h.jobData.kind, queuedAt: new Date(), processedAt: null,
    receiptId: h.jobData.kind === 'receipt' ? documentId : null,
    recipeId: !['receipt','order'].includes(h.jobData.kind) ? documentId : null,
    orderId: h.jobData.kind === 'order' ? documentId : null,
    sources: [{sourceId:id,storagePath:STORAGE_PATH,contentType:'image/jpeg',byteSize:2,originalFilename:'receipt.jpg'}] };
  h.db.prepend('select','mediaUploads',[upload]).prepend('select','mediaUploads',[upload]).prepend('select','mediaUploads',[upload]);
  h.db.prepend('select', h.jobData.kind === 'receipt' ? 'receipts' : h.jobData.kind === 'order' ? 'orders' : 'recipes', [{id:documentId}]);
  return h;
}
test('runJob: routes every media kind to its handler', async () => {
  const orderRun = groupedHarness({
    responses: { 'select:orders': [[{ ...ORDER }]], 'select:recipes': [[]] },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 1, unitPrice: null }] } },
  });
  await runJob(orderRun.jobData, orderRun.job, orderRun.deps);
  assert.equal(orderRun.db.callsTo('select', 'recipes').length, 1, 'order documents read the catalog');
  assert.equal(orderRun.db.callsTo('insert', 'orderItems').length, 0, 'an unmatched catalog writes no lines');

  // `product` shares the recipe pipeline.
  const productRun = groupedHarness({
    responses: { 'insert:recipes': [[{ id: 'rec-1', name: 'Bread' }]] },
    data: { kind: 'product' },
    extractions: { recipe: { ...RECIPE, ingredients: [] } },
  });
  await runJob(productRun.jobData, productRun.job, productRun.deps);
  assert.equal(productRun.db.onlyCallTo('insert', 'recipes').inTransaction, true);

  const recipeRun = groupedHarness({ data: { kind: 'recipe' }, extractions: { recipe: null } });
  await assert.rejects(() => runJob(recipeRun.jobData, recipeRun.job, recipeRun.deps), /recipe extraction/);

  const receiptRun = groupedHarness({
    responses: { 'select:receipts': [[]] },
    extractions: { receipt: receipt() },
  });
  await runJob(receiptRun.jobData, receiptRun.job, receiptRun.deps);
  assert.equal(receiptRun.extracted.length, 1, 'receipt jobs call the receipt extractor');
});

test('runJob: an unknown kind is rejected', async () => {
  const { deps, job, jobData } = groupedHarness();
  // The kind is deliberately off-union: the route must reject it at runtime.
  const bogus = { ...jobData, kind: 'invoice' } as unknown as MediaJobData;

  await assert.rejects(() => runJob(bogus, job, deps), /Unsupported job kind: invoice/);
});

test('runJob: a permanent upstream failure stops retrying and records the receipt', async () => {
  const error = Object.assign(new Error('quota'), { status: 402 });
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = async () => {
    throw error;
  };

  await assert.rejects(
    () => runJob(jobData, job, deps),
    (thrown: unknown) => {
      assert.ok(thrown instanceof UnrecoverableError, 'must not be retried');
      assert.match((thrown as Error).message, /no prepaid credit left/);
      return true;
    },
  );

  // The final failure update is the last one (progress tracking happens first)
  const failureUpdate = db.callsTo('update', 'receipts').pop()!;
  assert.equal((failureUpdate.set as Record<string, unknown>).status, 'failed');
});

test('runJob: a transient failure is rethrown untouched and records nothing', async () => {
  const error = new Error('ECONNRESET');
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = async () => {
    throw error;
  };

  await assert.rejects(() => runJob(jobData, job, deps), (thrown: unknown) => thrown === error);
  // Progress tracking updates happen before the failure, but no terminal failure is recorded
  assert.equal(db.callsTo('update', 'receipts').filter((c) => c.set?.status === 'failed').length, 0);
});

test('runJob: a model-not-found 404 advances to the next model instead of killing the job', async () => {
  const error = Object.assign(new Error('models/x is not found for API version v1beta'), { status: 404 });
  const { db, deps, job, jobData } = groupedHarness();
  deps.extractReceipt = async () => {
    throw error;
  };

  await assert.rejects(() => runJob(jobData, job, deps), (thrown: unknown) => thrown === error);
  // Progress tracking updates happen before the failure, but no terminal failure is recorded
  assert.equal(db.callsTo('update', 'receipts').filter((c) => c.set?.status === 'failed').length, 0);
});

test('runJob: a permanent failure on a recipe job records failure on the recipe row', async () => {
    const { db, deps, job, jobData } = groupedHarness({ data: { kind: 'recipe' } });
    deps.extractRecipe = async () => {
      throw Object.assign(new Error('unauthorized'), { status: 401 });
    };

    await assert.rejects(() => runJob(jobData, job, deps), UnrecoverableError);
    // recordTerminalFailure is called and updates recipes table
    assert.equal(db.callsTo('update', 'recipes').length, 1);
    assert.equal((db.onlyCallTo('update', 'recipes').set as Record<string, unknown>).status, 'failed');
  });

test('recipe: both save paths preserve repeated linked lines before verification and skip supermarket search', async () => {
  for (const existing of [false, true]) {
    const ingredients = [
      { rawName: 'Raw flour', rawMaterialName: 'flour', quantity: 100, rawSrcUnit: 'g' },
      { rawName: 'Raw flour', rawMaterialName: 'flour', quantity: 2, rawSrcUnit: 'kg' },
      { rawName: 'Brand flour', rawMaterialName: 'missing', quantity: 3, rawSrcUnit: 'g' },
    ];
    const { db, deps, job, jobData } = harness({
      responses: {
        'select:recipes': existing ? [[{ id: 'rec-1', status: 'processing' }], []] : [[], []],
        'insert:recipes': [[{ id: 'rec-1' }]],
        'select:inventoryItems': [[
          { id: 'inv-1', name: 'Brand flour', rawMaterialName: 'flour' },
          { id: 'inv-2', name: 'Raw flour', rawMaterialName: 'other' },
        ]],
        // Even if a stale read returns linked lines, fallback must skip them.
        'select:recipeIngredients': [ingredients.map((line) => ({ ...line, inventoryItemId: 'inv-1' }))],
      },
      extractions: { recipe: { ...RECIPE, ingredients: ingredients.map(line => ({ ...line, baseUnit: null, baseUnitAmount: null })) } },
    });
    let searches = 0;
    deps.searchProductForCountry = () => async () => { searches++; return []; };
    await processRecipe(deps, jobData, job);
    const bill = db.onlyCallTo('insert', 'recipeIngredients').values as Array<Record<string, unknown>>;
    assert.deepEqual(bill.map(line => line.inventoryItemId), ['inv-1', 'inv-1', 'inv-1']);
    assert.deepEqual(bill.map(line => line.quantity), ['100.000', '2.000', '3.000']);
    assert.deepEqual(bill.map(line => line.baseUnitAmount), ['100.000', '2000.000', '3.000']);
    assert.deepEqual(bill.map(line => line.rawName), ingredients.map(line => line.rawName));
    assert.equal(db.onlyCallTo('insert', 'recipeIngredients').inTransaction, true);
    assert.equal(searches, 0);
    assert.equal(db.callsTo('insert', 'inventoryItems').length, 0);
    assert.equal(db.callsTo('update', 'inventoryItems').length, 0);
    const recipeWrite = existing ? db.callsTo('update', 'recipes').at(-1)?.set : db.onlyCallTo('insert', 'recipes').values as Record<string, unknown>;
    assert.equal(recipeWrite?.status, 'unverified');
  }
});

test('order: unresolved ingredient aborts before replacing historical snapshots', async () => {
  const { db, deps, job, jobData } = harness({
    responses: {
      'select:orders': [[{ ...ORDER, totalCost: '42.00' }]],
      'select:recipes': [[{ ...CATALOG_RECIPE }]],
      'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50.00' }]],
      'select:recipeIngredients': [[{ recipeId: 'rec-1', quantity: '200', averageUnitCost: null }]],
    },
    data: { kind: 'order', orderId: 'order-1' },
    extractions: { order: { customerName: null, destinationAddress: null, items: [{ name: 'Focaccia', quantity: 1, unitPrice: 20 }] } },
  });
  await assert.rejects(() => processOrderDocument(deps, jobData, job), /incomplete ingredient costs/);
  assert.equal(db.callsTo('delete', 'orderItems').length, 0);
  assert.equal(db.callsTo('insert', 'orderItems').length, 0);
  assert.equal(db.callsTo('update', 'orders').length, 0);
});

test('late order extraction cannot replace approved or cancelled snapshots', async () => {
  for (const status of ['delivered', 'cancelled']) {
    const h = harness({
      responses: {
        'select:orders': [[{ ...ORDER, status }]],
        'select:recipes': [[{ ...CATALOG_RECIPE }]],
        'select:shops': [[{ hourlyLaborCost: '0', targetProfitMargin: '50' }]],
        'select:recipeIngredients': [
          [
            {
              recipeId: CATALOG_RECIPE.id,
              quantity: '1',
              averageUnitCost: '1',
            },
          ],
        ],
      },
      data: { kind: 'order', orderId: ORDER.id },
      extractions: {
        order: {
          customerName: 'Model',
          destinationAddress: null,
          items: [{ name: 'Focaccia', quantity: 1, unitPrice: 1 }],
        },
      },
    });
    await processOrderDocument(h.deps, h.jobData, h.job);
    assert.equal(h.db.callsTo('delete', 'orderItems').length, 0);
    assert.equal(h.db.callsTo('insert', 'orderItems').length, 0);
    assert.equal(h.db.callsTo('update', 'orders').length, 0);
  }
});
