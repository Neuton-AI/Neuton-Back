/**
 * Stored-XSS validation tests for #116.
 *
 * Every endpoint that persists free text must refuse values carrying HTML
 * characters *before* anything is written: `<` and `>` are the only characters
 * every tag needs, so a 400 on those keeps raw markup out of the database
 * without anyone having to parse HTML. The order payloads below are the
 * ticket's original reproduction steps verbatim, so the exact attack stays
 * covered; the rest walk the same guard across the shop, catalog and upload
 * schemas it was applied to.
 *
 * Each harness stubs the guards but registers the
 * real routes, and a rejected request must leave the scripted database
 * untouched — proof the check sits in front of the write, not after it.
 */
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import type { Order } from '../src/db/schema/orders.js';
import { buildCatalogApp } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';
import { buildOrdersApp, SHOP_ID, TEST_SHOP } from './support/ordersApp.js';
import { buildReceiptsApp } from './support/receiptsApp.js';
import { buildShopApp } from './support/shopApp.js';

const RECIPE_ID = '11111111-1111-1111-1111-111111111111';
const ORDER_ID = '44444444-4444-4444-4444-444444444444';
const reviewedOrderFields = {
  orderDate: '2026-10-08T09:00:00.000Z',
  deliveryDate: '2026-10-08',
  deliveryFee: 0,
  items: [{ recipeId: RECIPE_ID, quantity: 1, expectedUnitPrice: '4.71' }],
};

type Harness = {
  app: Awaited<ReturnType<typeof buildOrdersApp>>['app'];
  db: FakeDb;
  close(): Promise<void>;
};

async function post(h: Harness, url: string, payload: Record<string, unknown>) {
  const response = await h.app.inject({ method: 'POST', url, payload });
  const body: unknown = response.json();
  return { status: response.statusCode, body };
}

const validationBody = z.object({
  error: z.object({
    code: z.string(),
    details: z.array(
      z.object({ path: z.array(z.union([z.string(), z.number()])) }),
    ),
  }),
});

/** The field names a 400 pointed at, sorted so the assertion is order-free. */
function flaggedPaths(body: unknown): string[] {
  const { error } = validationBody.parse(body);
  assert.equal(error.code, 'VALIDATION_ERROR');
  return error.details.map((issue) => String(issue.path[0])).sort();
}

async function ordersHarness(
  responses: Record<string, unknown[]> = {},
): Promise<Harness> {
  const db = new FakeDb({ 'select:shops': [[TEST_SHOP]], ...responses });
  const testApp = await buildOrdersApp();
  testApp.use({ db });
  return { app: testApp.app, db, close: testApp.close };
}

async function catalogHarness(): Promise<Harness> {
  const db = new FakeDb({});
  const testApp = await buildCatalogApp();
  testApp.use({
    db,
    deleteObject: () => Promise.resolve(undefined),
  });
  return { app: testApp.app, db, close: testApp.close };
}

async function receiptsHarness(): Promise<Harness> {
  const db = new FakeDb({});
  const testApp = await buildReceiptsApp();
  testApp.use({
    db,
    deleteObject: () => Promise.resolve(undefined),
  });
  return { app: testApp.app, db, close: testApp.close };
}

test('POST /orders refuses the ticket payloads with 400 and writes nothing', async () => {
  const h = await ordersHarness();
  try {
    const { status, body } = await post(h, '/api/v1/orders', {
      customerName: '<script>alert(1)</script><img src=x onerror=alert(2)>',
      destinationAddress: '<svg onload=alert(3)>',
      ...reviewedOrderFields,
    });

    assert.equal(status, 400);
    assert.deepEqual(flaggedPaths(body), [
      'customerName',
      'destinationAddress',
    ]);
    assert.deepEqual(
      h.db.calls,
      [],
      'a rejected order must not touch the database',
    );
  } finally {
    await h.close();
  }
});

test('POST /orders stores plain text verbatim — the guard rejects, it never rewrites', async () => {
  const customerName = `Dana O'Brien & Sons "Catering"`;
  const destinationAddress = '12 HaYarkon St, Apt #4 — 100% on time';
  const h = await ordersHarness({
    'select:recipes': [
      [
        {
          id: RECIPE_ID,
          name: 'Focaccia',
          isActive: true,
          status: 'verified',
          prepTimeMinutes: 30,
          yieldQuantity: '4',
          targetMarginPct: null,
        },
      ],
    ],
    'select:recipeIngredients': [
      [{ recipeId: RECIPE_ID, quantity: '1.000', averageUnitCost: '2.00' }],
    ],
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [
      [
        {
          id: ORDER_ID,
          shopId: SHOP_ID,
          userId: null,
          status: 'processing',
          orderNumber: 1,
          customerName,
          destinationAddress,
          orderDate: new Date('2026-01-01T00:00:00.000Z'),
          deliveryDate: reviewedOrderFields.deliveryDate,
          profitSnapshot: '6.55',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          cancellationMadeItems: null,
          cancelledAt: null,
          cancelledByUserId: null,
          deliveryFee: '5.00',
          appliedProfitMargin: '30.00',
          totalCost: '3.63',
          totalAmount: '10.18',
        } satisfies Order,
      ],
    ],
    'insert:orderItems': [[]],
  });
  try {
    const { status } = await post(h, '/api/v1/orders', {
      customerName,
      destinationAddress,
      ...reviewedOrderFields,
    });

    assert.equal(
      status,
      201,
      'apostrophes, quotes and ampersands are text, not markup',
    );
    const insert = h.db.onlyCallTo('insert', 'orders');
    const values = z
      .object({
        customerName: z.string(),
        destinationAddress: z.string(),
      })
      .parse(insert.values);
    assert.equal(values.customerName, customerName);
    assert.equal(values.destinationAddress, destinationAddress);
  } finally {
    await h.close();
  }
});

test('PATCH /shop refuses HTML in storeAddress, name and timezone', async () => {
  const testApp = await buildShopApp();
  try {
    const response = await testApp.app.inject({
      method: 'PATCH',
      url: '/api/v1/shop',
      payload: {
        name: '<img src=x onerror=alert(2)>',
        storeAddress: '<svg onload=alert(3)>',
        timezone: '<script>alert(1)</script>',
      },
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(flaggedPaths(response.json()), [
      'name',
      'storeAddress',
      'timezone',
    ]);
  } finally {
    await testApp.close();
  }
});

test('POST /shops refuses HTML in the shop address', async () => {
  const testApp = await buildShopApp();
  try {
    const response = await testApp.app.inject({
      method: 'POST',
      url: '/api/v1/shops',
      payload: {
        name: 'Test Shop',
        countryCode: 'IL',
        storeAddress: '<svg onload=alert(3)>',
      },
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(flaggedPaths(response.json()), ['storeAddress']);
  } finally {
    await testApp.close();
  }
});

test('POST /recipes refuses HTML wherever the recipe text lives', async () => {
  const clean = {
    name: 'Focaccia',
    ingredients: [
      {
        extractedName: 'Flour',
        rawMaterialName: 'Flour',
        quantity: 1,
        rawSrcUnit: 'kg',
      },
    ],
  };
  // Short enough for every field's own length cap, so the only issue raised
  // is the HTML one and the assertion stays exact.
  const payload = '<svg onload=alert(3)>';

  for (const field of ['name', 'description', 'steps', 'yieldUnit'] as const) {
    const h = await catalogHarness();
    try {
      const { status, body } = await post(h, '/api/v1/recipes', {
        ...clean,
        [field]:
          field === 'steps'
            ? [{ stepNumber: 1, instruction: payload }]
            : payload,
      });

      assert.equal(status, 400, `${field} must be rejected`);
      assert.deepEqual(flaggedPaths(body), [field]);
      assert.deepEqual(
        h.db.calls,
        [],
        `${field}: nothing reaches the database`,
      );
    } finally {
      await h.close();
    }
  }

  const h = await catalogHarness();
  try {
    const { status, body } = await post(h, '/api/v1/recipes', {
      ...clean,
      ingredients: [
        {
          extractedName: '<b>Flour</b>',
          rawMaterialName: 'Flour',
          quantity: 1,
          rawSrcUnit: 'kg',
        },
      ],
    });
    assert.equal(status, 400, 'ingredient text is covered too');
    assert.deepEqual(flaggedPaths(body), ['ingredients']);
  } finally {
    await h.close();
  }
});

test('POST /uploads/presign refuses an HTML originalFilename', async () => {
  const h = await receiptsHarness();
  try {
    const { status, body } = await post(h, '/api/v1/uploads/presign', {
      kind: 'receipt',
      sources: [
        {
          contentType: 'image/jpeg',
          byteSize: 1,
          originalFilename: '<img src=x onerror=alert(2)>.jpg',
        },
      ],
    });

    assert.equal(status, 400);
    assert.deepEqual(flaggedPaths(body), ['sources']);
    assert.deepEqual(h.db.calls, [], 'nothing reaches the database');
  } finally {
    await h.close();
  }
});
