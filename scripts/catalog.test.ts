import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeDb, type FakeResponses } from './support/fakeDb.js';
import { buildCatalogApp } from './support/catalogApp.js';
import { queueVersionedMutation, versionedMutationHeaders } from './support/versionedMutation.js';

const recipeId = '66666666-6666-6666-6666-666666666666';
const url = `/api/v1/recipes/${recipeId}`;
const headers = versionedMutationHeaders();

async function harness(responses: FakeResponses) {
  const db = new FakeDb(responses);
  const app = await buildCatalogApp();
  app.use({ db: db as never });
  return {
    db,
    archive: (metadata: Partial<typeof headers> = headers) => app.app.inject({ method: 'POST', url: `${url}/archive`, headers: metadata }),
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
    assert.equal(update.inTransaction, true);
    assert.equal(update.set?.isActive, false);
    assert.ok(update.set?.updatedAt instanceof Date);
    assert.deepEqual(Object.keys(update.set!).sort(), ['isActive', 'updatedAt']);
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
    assert.equal((response.json() as { error: { code: string } }).error.code, 'NOT_FOUND');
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
    for (const name of Object.keys(headers) as (keyof typeof headers)[]) {
      const incomplete: Partial<typeof headers> = { ...headers };
      delete incomplete[name];
      const response = await h.archive(incomplete);
      assert.equal(response.statusCode, 400, name);
    }
    assert.equal((await h.remove()).statusCode, 404);
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});
