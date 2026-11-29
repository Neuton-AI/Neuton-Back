import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeDb, type FakeResponses } from './support/fakeDb.js';
import { buildCatalogApp } from './support/catalogApp.js';

const recipeId = '66666666-6666-6666-6666-666666666666';
const url = `/api/v1/recipes/${recipeId}`;

async function harness(responses: FakeResponses) {
  const db = new FakeDb(responses);
  const app = await buildCatalogApp();
  app.use({ db: db as never });
  return {
    db,
    archive: () => app.app.inject({ method: 'DELETE', url }),
    close: () => app.close(),
  };
}

test('legacy recipe delete only updates the recipe’s active flag and timestamp', async () => {
  const h = await harness({ 'update:recipes': [[{ id: recipeId }]] });
  try {
    const response = await h.archive();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, mode: 'soft' });
    assert.deepEqual(h.db.callSequence(), ['update:recipes']);
    const update = h.db.onlyCallTo('update', 'recipes');
    assert.equal(update.set?.isActive, false);
    assert.ok(update.set?.updatedAt instanceof Date);
    assert.deepEqual(Object.keys(update.set!).sort(), ['isActive', 'updatedAt']);
  } finally {
    await h.close();
  }
});

test('legacy recipe delete succeeds when the recipe is already archived', async () => {
  const h = await harness({ 'update:recipes': [[]], 'select:recipes': [[{ id: recipeId }]] });
  try {
    const response = await h.archive();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, mode: 'soft' });
    assert.deepEqual(h.db.callSequence(), ['update:recipes', 'select:recipes']);
  } finally {
    await h.close();
  }
});

test('legacy recipe delete returns 404 for a recipe missing in this shop', async () => {
  const h = await harness({ 'update:recipes': [[]], 'select:recipes': [[]] });
  try {
    const response = await h.archive();
    assert.equal(response.statusCode, 404);
    assert.equal((response.json() as { error: { code: string } }).error.code, 'NOT_FOUND');
    assert.deepEqual(h.db.callSequence(), ['update:recipes', 'select:recipes']);
  } finally {
    await h.close();
  }
});

test('legacy recipe delete returns a database error without performing cleanup', async () => {
  const h = await harness({});
  h.db.failOn('update', 'recipes', new Error('database failure'));
  try {
    const response = await h.archive();
    assert.equal(response.statusCode, 500);
    assert.deepEqual(h.db.callSequence(), ['update:recipes']);
  } finally {
    await h.close();
  }
});
