import { requireTestValue } from './support/requireTestValue.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogApp } from './support/catalogApp.js';
import { FakeDb, type FakeResponses } from './support/fakeDb.js';
import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const recipeId = '66666666-6666-6666-6666-666666666666';
const url = `/api/v1/recipes/${recipeId}`;
const headers = versionedMutationHeaders();

async function harness(responses: FakeResponses) {
  const db = new FakeDb(responses);
  const app = await buildCatalogApp();
  app.use({ db });
  return {
    db,
    archive: (metadata: Partial<typeof headers> = headers) =>
      app.app.inject({
        method: 'POST',
        url: `${url}/archive`,
        headers: metadata,
      }),
    remove: () => app.app.inject({ method: 'DELETE', url }),
    close: () => app.close(),
  };
}

test('versioned recipe archive updates the active flag and timestamp in the sync transaction', async () => {
  const h = await harness({ 'update:recipes': [[{ id: recipeId }]] });
  try {
    const response = await h.archive(queueVersionedMutation(h.db, recipeId));
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true });
    const update = h.db.onlyCallTo('update', 'recipes');
    const set = requireTestValue(update.set);
    assert.equal(update.inTransaction, true);
    assert.equal(set.isActive, false);
    assert.ok(set.updatedAt instanceof Date);
    assert.deepEqual(Object.keys(set).sort(), ['isActive', 'updatedAt']);
  } finally {
    await h.close();
  }
});

test('recipe archive advances the timestamp for a new mutation on an already archived recipe', async () => {
  const h = await harness({ 'update:recipes': [[], [{ id: recipeId }]] });
  try {
    const response = await h.archive(queueVersionedMutation(h.db, recipeId));
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true });
    const updates = h.db.callsTo('update', 'recipes');
    assert.equal(updates.length, 2);
    assert.deepEqual(Object.keys(updates[1]?.set ?? {}), ['updatedAt']);
  } finally {
    await h.close();
  }
});

test('recipe archive returns 404 for a recipe missing in this shop', async () => {
  const h = await harness({});
  try {
    const response = await h.archive();
    assert.equal(response.statusCode, 404);
    assert.equal(
      readTestResponseField(response.json(), 'error', 'code'),
      'NOT_FOUND',
    );
    assert.deepEqual(h.db.callsTo('update', 'recipes'), []);
  } finally {
    await h.close();
  }
});

test('recipe archive stops the sync transaction when the database rejects the update', async () => {
  const h = await harness({});
  h.db.failOn('update', 'recipes', new Error('database failure'));
  try {
    const response = await h.archive(queueVersionedMutation(h.db, recipeId));
    assert.equal(response.statusCode, 500);
    assert.equal(h.db.callSequence().at(-1), 'update:recipes');
  } finally {
    await h.close();
  }
});

test('recipe archive requires all version headers and the old DELETE is unregistered', async () => {
  const h = await harness({});
  try {
    const entries = Object.entries(headers);
    for (const [name] of entries) {
      const incomplete = Object.fromEntries(
        entries.filter(([key]) => key !== name),
      );
      const response = await h.archive(incomplete);
      assert.equal(response.statusCode, 400, name);
    }
    assert.equal((await h.remove()).statusCode, 404);
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});
