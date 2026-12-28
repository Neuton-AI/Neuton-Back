import { z } from 'zod';
import type { ShopRole } from '../src/modules/identity/contracts.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogApp, SHOP_ID } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';
import { buildReceiptsApp } from './support/receiptsApp.js';
import { recipeRow } from './support/recipeFixture.js';
import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const ID = '66666666-6666-6666-6666-666666666666';
const LINE_ID = '77777777-7777-7777-7777-777777777777';
const INGREDIENT = {
  extractedName: 'Flour',
  rawMaterialName: 'Flour',
  quantity: 2,
  rawSrcUnit: 'kg',
};

async function catalog(
  responses: Record<string, unknown[]> = {},
  role: ShopRole = 'owner',
) {
  const h = await buildCatalogApp(role);
  const db = new FakeDb(responses);
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  return { ...h, db };
}

test('recipe verification saves corrections and verifies in one transaction', async () => {
  const h = await catalog({
    'select:recipes': [[{ id: ID, status: 'unverified' }]],
    'update:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
  });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(h.db, ID),
      payload: { ingredients: [INGREDIENT] },
    });
    assert.equal(response.statusCode, 200);
    const recipe = recipeRow({ id: ID, status: 'verified' });
    assert.deepEqual(response.json(), {
      recipe: {
        ...recipe,
        createdAt: recipe.createdAt.toISOString(),
        updatedAt: recipe.updatedAt.toISOString(),
        photos: [],
      },
    });
    assert.equal(h.db.onlyCallTo('update', 'recipes').set?.status, 'verified');
    assert.equal(
      h.db.onlyCallTo('delete', 'recipeIngredients').inTransaction,
      true,
    );
    const insert = h.db.onlyCallTo('insert', 'recipeIngredients');
    assert.equal(insert.inTransaction, true);
    assert.deepEqual(insert.values, [
      {
        shopId: SHOP_ID,
        recipeId: ID,
        inventoryItemId: null,
        generalPriceId: null,
        extractedName: 'Flour',
        rawMaterialName: 'Flour',
        quantity: '2.000',
        rawSrcUnit: 'kg',
        baseUnit: 'g',
        baseUnitAmount: '2000.000',
      },
    ]);
    assert.equal(
      h.db.calls.some((call) => call.table === 'receipts'),
      false,
    );
  } finally {
    await h.close();
  }
});

test('recipe verification without corrections preserves ingredients', async () => {
  const h = await catalog({
    'select:recipes': [[{ id: ID, status: 'unverified' }]],
    'update:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
  });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {},
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(h.db.callsTo('delete', 'recipeIngredients'), []);
    assert.deepEqual(h.db.callsTo('insert', 'recipeIngredients'), []);
  } finally {
    await h.close();
  }
});

test('recipe verification preserves missing and already-verified errors without writes', async () => {
  for (const [rows, expected] of [
    [[], 404],
    [[{ id: ID, status: 'verified' }], 409],
  ] as const) {
    const h = await catalog({ 'select:recipes': [rows] });
    try {
      const headers =
        rows.length > 0
          ? queueVersionedMutation(h.db, ID)
          : versionedMutationHeaders();
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${ID}/verify`,
        headers,
        payload: {},
      });
      assert.equal(response.statusCode, expected);
      assert.deepEqual(h.db.callsTo('update', 'recipes'), []);
    } finally {
      await h.close();
    }
  }
});

test('recipe verification rejects invalid IDs and invalid corrections before database access', async () => {
  const h = await catalog();
  try {
    for (const [id, payload] of [
      ['invalid', {}],
      [ID, { ingredients: [] }],
      [ID, { ingredients: [{ ...INGREDIENT, quantity: 0 }] }],
      [
        ID,
        {
          ingredients: [
            { ...INGREDIENT, extractedName: '<script>bad</script>' },
          ],
        },
      ],
    ] as const) {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${id}/verify`,
        headers: versionedMutationHeaders(),
        payload,
      });
      assert.equal(response.statusCode, 400);
    }
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});

test('recipe verification still requires an owner or admin', async () => {
  const h = await catalog({}, 'member');
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: versionedMutationHeaders(),
      payload: {},
    });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});

test('the shared catalog verification URLs are removed for both entity types', async () => {
  const h = await catalog();
  try {
    for (const type of ['receipt', 'recipe']) {
      const response = await h.app.inject({
        method: 'POST',
        url: `/api/v1/catalog/${type}/${ID}/verify`,
        payload: {},
      });
      assert.equal(response.statusCode, 404);
    }
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});

test('receipt verification uses its own route and preserves corrected source units', async () => {
  const h = await buildReceiptsApp();
  const db = new FakeDb({
    'select:receipts': [[{ id: ID, status: 'unverified' }]],
    'select:receiptItems': [
      [
        {
          id: LINE_ID,
          rawName: 'Flour',
          srcUnit: 'g',
          quantity: '1.000',
          unitPrice: '2.0000',
        },
      ],
    ],
  });
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/receipts/${ID}/verify`,
      headers: queueVersionedMutation(db, ID),
      payload: { items: [{ id: LINE_ID, accepted: false, srcUnit: 'kg' }] },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      receiptId: ID,
      status: 'verified',
      accepted: 0,
      rejected: 1,
    });
    assert.equal(db.onlyCallTo('update', 'receiptItems').set?.srcUnit, 'kg');
    assert.equal(db.onlyCallTo('update', 'receipts').set?.status, 'verified');
    assert.deepEqual(db.callsTo('update', 'inventoryItems'), []);
    assert.equal(
      db.calls.some((call) => call.table === 'recipes'),
      false,
    );
  } finally {
    await h.close();
  }
});

test('recipe verification retains normalized supermarket ingredient corrections', async () => {
  const h = await catalog({
    'select:recipes': [[{ id: ID, status: 'unverified' }]],
    'update:recipes': [[recipeRow({ id: ID, status: 'verified' })]],
    'select:generalPrices': [[{ id: LINE_ID }]],
  });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(h.db, ID),
      payload: {
        ingredients: [
          {
            ...INGREDIENT,
            generalPriceId: LINE_ID,
            rawMaterialName: 'flour',
            baseUnit: 'g',
            baseUnitAmount: 2000,
          },
        ],
      },
    });
    assert.equal(response.statusCode, 200);
    const saved = z
      .array(z.record(z.string(), z.unknown()))
      .parse(h.db.onlyCallTo('insert', 'recipeIngredients').values);
    assert.equal(saved.at(0)?.generalPriceId, LINE_ID);
    assert.equal(saved.at(0)?.baseUnit, 'g');
    assert.equal(saved.at(0)?.baseUnitAmount, '2000.000');
  } finally {
    await h.close();
  }
});
