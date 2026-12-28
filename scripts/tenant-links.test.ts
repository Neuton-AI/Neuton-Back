import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogApp } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';
import { queueVersionedMutation } from './support/versionedMutation.js';

const ID = '66666666-6666-4666-8666-666666666666';
const FOREIGN_ID = '88888888-8888-4888-8888-888888888888';
const ingredient = {
  extractedName: 'Flour',
  rawMaterialName: 'Flour',
  quantity: 1,
  rawSrcUnit: 'kg',
  inventoryItemId: FOREIGN_ID,
};

for (const method of ['POST', 'PATCH'] as const) {
  test(`${method} recipe rejects foreign category/inventory before writes`, async () => {
    for (const payload of [
      { name: 'Test', ingredients: [ingredient] },
      {
        name: 'Test',
        ingredients: [{ ...ingredient, inventoryItemId: undefined }],
        categoryId: FOREIGN_ID,
      },
    ]) {
      const h = await buildCatalogApp();
      const db = new FakeDb({
        'select:recipes': [[{ id: ID }]],
        'insert:recipes': [[{ id: ID }]],
        'update:recipes': [[{ id: ID }]],
      });
      h.use({
        db,
        deleteObject: () => Promise.resolve(undefined),
      });
      try {
        const headers =
          method === 'PATCH' ? queueVersionedMutation(db, ID) : undefined;
        const response = await h.app.inject({
          method,
          url: `/api/v1/recipes${method === 'PATCH' ? `/${ID}` : ''}`,
          headers,
          payload,
        });
        assert.equal(response.statusCode, 403, response.body);
        assert.equal(
          db.calls.filter(
            (call) => call.op !== 'select' && call.op !== 'execute',
          ).length,
          0,
        );
      } finally {
        await h.close();
      }
    }
  });
}

test('verification rejects foreign inventory before status change or ingredient deletion', async () => {
  const h = await buildCatalogApp();
  const db = new FakeDb({
    'select:recipes': [[{ id: ID, status: 'unverified' }]],
    'update:recipes': [[{ id: ID, status: 'verified' }]],
  });
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${ID}/verify`,
      headers: queueVersionedMutation(db, ID),
      payload: { ingredients: [ingredient] },
    });
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(
      db.calls.filter((call) => call.op !== 'select' && call.op !== 'execute')
        .length,
      0,
    );
  } finally {
    await h.close();
  }
});
