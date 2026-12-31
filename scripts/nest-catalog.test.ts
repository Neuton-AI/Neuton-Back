import { z } from 'zod';
import { requireTestValue } from './support/requireTestValue.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import type {
  Category,
  InventoryItem,
  Recipe,
} from '../src/db/schema/catalog.js';
import { availableRecipeQuota, FakeDb } from './support/fakeDb.js';
import { buildNestCatalogApp, SHOP_ID } from './support/nestCatalogApp.js';
import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const createdAt = new Date('2026-01-01T00:00:00Z');
const category = {
  id: '11111111-1111-1111-1111-111111111111',
  shopId: SHOP_ID,
  name: 'Flour',
  createdAt,
} satisfies Category;
const inventory = {
  id: '44444444-4444-4444-4444-444444444444',
  shopId: SHOP_ID,
  categoryId: category.id,
  name: 'Flour',
  rawMaterialName: 'flour',
  sku: null,
  imageUrl: null,
  unit: 'kg',
  baseUnit: 'g',
  baseUnitAmount: '1000.000',
  baseUnitCost: '0.002000',
  baseUnitAverageCost: '0.001500',
  currentQuantity: '2.000',
  reorderLevel: '2.000',
  lastUnitCost: '2.0000',
  averageUnitCost: '1.5000',
  isActive: true,
  createdAt,
  updatedAt: createdAt,
} satisfies InventoryItem;
const headers = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };
const recipe = {
  id: '66666666-6666-6666-6666-666666666666',
  shopId: SHOP_ID,
  categoryId: category.id,
  name: 'Reviewed bread',
  description: null,
  imageUrl: null,
  previewPhotoId: null,
  prepTimeMinutes: 0,
  yieldQuantity: '2.000',
  yieldUnit: 'portion',
  targetMarginPct: null,
  allergens: ['gluten'],
  steps: [{ stepNumber: 1, instruction: 'Use the reviewed quantity' }],
  isActive: true,
  status: 'unverified',
  errorMessage: null,
  createdAt,
  updatedAt: createdAt,
} satisfies Recipe;
const ingredient = {
  id: 'line',
  inventoryItemId: inventory.id,
  generalPriceId: null,
  extractedName: 'User corrected flour',
  rawMaterialName: 'corrected flour',
  rawSrcUnit: 'g',
  baseUnit: 'g',
  baseUnitAmount: '100.000',
  quantity: '100.000',
  retrievedName: 'Flour',
  currentQuantity: '0.000',
  averageUnitCost: '0.002000',
};

test('catalog reads expose explicit fields and preserve decimal and date precision', async () => {
  const database = new FakeDb({
    'select:categories': [[{ ...category, privateColumn: 'do not expose' }]],
    'select:inventoryItems': [
      [
        { ...inventory, privateColumn: 'do not expose' },
        { ...inventory, reorderLevel: null },
      ],
    ],
  });
  const nest = await buildNestCatalogApp(database, 'member');
  try {
    const api = request(nest.app.getHttpServer());
    const categories = await api
      .get('/api/v1/categories')
      .set(headers)
      .expect(200);
    assert.deepEqual(categories.body, {
      categories: [{ ...category, createdAt: createdAt.toISOString() }],
    });
    const stocked = await api.get('/api/v1/inventory').set(headers).expect(200);
    const saved = {
      ...inventory,
      createdAt: createdAt.toISOString(),
      updatedAt: createdAt.toISOString(),
    };
    assert.deepEqual(stocked.body, {
      items: [
        { ...saved, isLowStock: true },
        { ...saved, reorderLevel: null, isLowStock: false },
      ],
    });
  } finally {
    await nest.close();
  }
});

test('Nest catalog rejects unauthenticated, foreign-shop and invalid queries before reads', async () => {
  const database = new FakeDb();
  const nest = await buildNestCatalogApp(database);
  try {
    assert.equal(
      (await request(nest.app.getHttpServer()).get('/api/v1/categories'))
        .status,
      401,
    );
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .get('/api/v1/inventory')
          .set({
            ...headers,
            'x-shop-id': '55555555-5555-5555-5555-555555555555',
          })
      ).status,
      403,
    );
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .get('/api/v1/inventory')
          .query({
            search: 'x'.repeat(121),
          })
          .set(headers)
      ).status,
      400,
    );
    assert.equal(database.calls.length, 0);
  } finally {
    await nest.close();
  }
});

test('recipe list and detail expose reviewed values and include sources only in detail', async () => {
  const row = {
    ...recipe,
    privateColumn: 'hidden',
    steps: [{ ...requireTestValue(recipe.steps[0]), privateNote: 'hidden' }],
  };
  const source = {
    sourceId: 'page',
    storagePath: `${SHOP_ID}/page.jpg`,
    contentType: 'image/jpeg',
    originalFilename: 'bread.jpg',
    byteSize: 50,
    privateNote: 'hidden',
  };
  const database = new FakeDb({
    'select:recipes': [[row], [row]],
    'select:recipeIngredients': [[ingredient], [ingredient]],
    'select:mediaUploads': [[{ sources: [source] }]],
  });
  const nest = await buildNestCatalogApp(database, 'member');
  try {
    const api = request(nest.app.getHttpServer());
    const list = await api
      .get('/api/v1/recipes?includeUnverified=true')
      .set(headers)
      .expect(200);
    const detail = await api
      .get(`/api/v1/recipes/${recipe.id}`)
      .set(headers)
      .expect(200);
    assert.equal(readTestResponseField(list.body, 'recipes', 'length'), 1);
    assert.equal(
      readTestResponseField(list.body, 'recipes', 0, 'sources'),
      undefined,
    );
    assert.deepEqual(readTestResponseField(detail.body, 'recipe', 'sources'), [
      {
        sourceId: source.sourceId,
        storagePath: source.storagePath,
        contentType: source.contentType,
        originalFilename: source.originalFilename,
        byteSize: source.byteSize,
      },
    ]);
    for (const value of [
      readTestResponseField(list.body, 'recipes', 0),
      readTestResponseField(detail.body, 'recipe'),
    ]) {
      const { costing, sources, ...publicRecipe } = z
        .record(z.string(), z.unknown())
        .parse(value);
      assert.deepEqual(publicRecipe, {
        ...recipe,
        createdAt: createdAt.toISOString(),
        updatedAt: createdAt.toISOString(),
        photos: [],
        orderPricing: {
          unitPrice: '0.13',
          unitCost: '0.1000',
          costComplete: true,
        },
        orderPricingError: null,
      });
      assert.deepEqual(publicRecipe.steps, recipe.steps);
      assert.equal(publicRecipe.yieldQuantity, '2.000');
      assert.equal(publicRecipe.createdAt, createdAt.toISOString());
      assert.equal(
        readTestResponseField(costing, 'ingredients', 0, 'extractedName'),
        'User corrected flour',
      );
      assert.equal(
        readTestResponseField(costing, 'ingredients', 0, 'retrievedName'),
        'Flour',
      );
      assert.equal(
        readTestResponseField(costing, 'ingredients', 0, 'baseUnitAmount'),
        '100.000',
      );
      assert.equal(readTestResponseField(costing, 'inStock'), false);
      assert.equal(readTestResponseField(costing, 'unitCost'), 0.1);
      assert.equal(
        JSON.stringify({ costing, sources }).includes('hidden'),
        false,
      );
    }
  } finally {
    await nest.close();
  }
});

test('recipe detail validates its ID before looking up a document', async () => {
  const database = new FakeDb();
  const nest = await buildNestCatalogApp(database);
  try {
    const response = await request(nest.app.getHttpServer())
      .get('/api/v1/recipes/not-a-uuid')
      .set(headers);
    assert.equal(response.status, 400);
    assert.equal(
      readTestResponseField(response.body, 'error', 'code'),
      'VALIDATION_ERROR',
    );
    assert.equal(database.calls.length, 0);
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .get(`/api/v1/recipes/${recipe.id}`)
          .set(headers)
      ).status,
      404,
    );
  } finally {
    await nest.close();
  }
});

test('category creation validates input, enforces roles, and maps the committed row explicitly', async () => {
  const database = new FakeDb({
    'insert:categories': [[{ ...category, privateColumn: 'hidden' }]],
  });
  const nest = await buildNestCatalogApp(database);
  const memberDatabase = new FakeDb();
  const member = await buildNestCatalogApp(memberDatabase, 'member');
  try {
    const invalid = await request(nest.app.getHttpServer())
      .post('/api/v1/categories')
      .set(headers)
      .send({ name: '<script>bad</script>' });
    assert.equal(invalid.status, 400);
    assert.equal(database.calls.length, 0);
    assert.equal(
      (
        await request(member.app.getHttpServer())
          .post('/api/v1/categories')
          .set(headers)
          .send({ name: 'Flour' })
      ).status,
      403,
    );
    assert.deepEqual(memberDatabase.calls, []);
    const created = await request(nest.app.getHttpServer())
      .post('/api/v1/categories')
      .set(headers)
      .send({ name: '  Flour  ' });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, {
      category: { ...category, createdAt: createdAt.toISOString() },
    });
    assert.deepEqual(database.onlyCallTo('insert', 'categories').values, {
      shopId: SHOP_ID,
      name: 'Flour',
    });
  } finally {
    await nest.close();
    await member.close();
  }
});

test('recipe creation stays pending, preserves supplied ingredient values, and checks roles and owned links', async () => {
  const created = { ...recipe, status: 'pending', categoryId: null };
  const database = new FakeDb({
    ...availableRecipeQuota,
    'insert:recipes': [[created]],
    'insert:recipeIngredients': [[]],
  });
  const nest = await buildNestCatalogApp(database);
  const memberDb = new FakeDb();
  const member = await buildNestCatalogApp(memberDb, 'member');
  const payload = {
    name: recipe.name,
    status: 'verified',
    steps: recipe.steps,
    ingredients: [
      {
        extractedName: 'User corrected flour',
        rawMaterialName: 'corrected flour',
        quantity: 1,
        rawSrcUnit: 'kg',
        baseUnit: 'g',
        baseUnitAmount: 1000,
      },
    ],
  };
  try {
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .post('/api/v1/recipes')
          .set(headers)
          .send({ ...payload, name: '<script>bad</script>' })
      ).status,
      400,
    );
    assert.equal(database.calls.length, 0);
    assert.equal(
      (
        await request(member.app.getHttpServer())
          .post('/api/v1/recipes')
          .set(headers)
          .send(payload)
      ).status,
      403,
    );
    assert.equal(memberDb.calls.length, 0);
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .post('/api/v1/recipes')
          .set(headers)
          .send({
            ...payload,
            categoryId: '55555555-5555-5555-5555-555555555555',
          })
      ).status,
      403,
    );
    assert.equal(
      database.calls.filter((call) => call.op !== 'select').length,
      0,
    );
    const response = await request(nest.app.getHttpServer())
      .post('/api/v1/recipes')
      .set(headers)
      .send(payload);
    assert.equal(response.status, 201);
    assert.equal(
      readTestResponseField(response.body, 'recipe', 'status'),
      'pending',
    );
    const stored = z
      .record(z.string(), z.unknown())
      .parse(database.onlyCallTo('insert', 'recipes').values);
    assert.equal(stored.status, 'pending');
    assert.equal(stored.name, recipe.name);
    assert.equal(stored.shopId, SHOP_ID);
    const lines = database.onlyCallTo('insert', 'recipeIngredients').values;
    assert.deepEqual(lines, [
      {
        shopId: SHOP_ID,
        recipeId: recipe.id,
        inventoryItemId: null,
        generalPriceId: null,
        extractedName: 'User corrected flour',
        rawMaterialName: 'corrected flour',
        quantity: '1.000',
        rawSrcUnit: 'kg',
        baseUnit: 'g',
        baseUnitAmount: '1000.000',
      },
    ]);
    assert.equal(
      database.transactionCount,
      2,
      'foreign-link attempt rolls back before successful create',
    );
    assert.equal(
      database.calls
        .filter((call) => call.op === 'insert')
        .every((call) => call.inTransaction),
      true,
    );
    assert.deepEqual(
      nest.audits.map((audit) => audit.eventType),
      ['RECIPE_CREATED'],
    );
  } finally {
    await nest.close();
    await member.close();
  }
});

test('recipe edits retain ingredients for metadata-only changes and convert reviewed quantities atomically', async () => {
  const database = new FakeDb({
    'select:recipes': [[{ id: recipe.id }], [{ id: recipe.id }]],
    'update:recipes': [[recipe], [recipe]],
  });
  const nest = await buildNestCatalogApp(database);
  try {
    const metadata = await request(nest.app.getHttpServer())
      .patch(`/api/v1/recipes/${recipe.id}`)
      .set(headers)
      .set(queueVersionedMutation(database, recipe.id))
      .send({ prepTimeMinutes: 30 });
    assert.equal(metadata.status, 200);
    assert.equal(database.callsTo('delete', 'recipeIngredients').length, 0);
    const edited = await request(nest.app.getHttpServer())
      .patch(`/api/v1/recipes/${recipe.id}`)
      .set(headers)
      .set(queueVersionedMutation(database, recipe.id, 101))
      .send({
        ingredients: [
          {
            extractedName: 'User corrected flour',
            rawMaterialName: 'User corrected flour',
            quantity: 1,
            rawSrcUnit: 'kg',
            baseUnit: 'ml',
            baseUnitAmount: 3,
          },
        ],
      });
    assert.equal(edited.status, 200);
    const lines = database.onlyCallTo('insert', 'recipeIngredients');
    assert.equal(lines.inTransaction, true);
    assert.deepEqual(lines.values, [
      {
        shopId: SHOP_ID,
        recipeId: recipe.id,
        inventoryItemId: null,
        generalPriceId: null,
        extractedName: 'User corrected flour',
        rawMaterialName: 'User corrected flour',
        quantity: '1.000',
        rawSrcUnit: 'kg',
        baseUnit: 'g',
        baseUnitAmount: '1000.000',
      },
    ]);
    assert.deepEqual(
      nest.audits.map((audit) => audit.eventType),
      ['RECIPE_UPDATED', 'RECIPE_UPDATED'],
    );
    const missingRecipeId = '77777777-7777-4777-8777-777777777777';
    const missing = await request(nest.app.getHttpServer())
      .patch(`/api/v1/recipes/${missingRecipeId}`)
      .set(headers)
      .set(versionedMutationHeaders())
      .send({ name: 'Missing' });
    assert.equal(missing.status, 404);
    assert.equal(
      readTestResponseField(missing.body, 'error', 'code'),
      'NOT_FOUND',
    );
    assert.equal(database.callsTo('select', 'recipes').length, 2);
    assert.equal(database.callsTo('update', 'recipes').length, 2);
  } finally {
    await nest.close();
  }
});

test('recipe verification saves user corrections atomically and rejects repeated approval', async () => {
  const database = new FakeDb({
    'select:recipes': [
      [{ id: recipe.id, status: 'unverified' }],
      [{ id: recipe.id, status: 'verified' }],
    ],
    'update:recipes': [[{ ...recipe, status: 'verified' }]],
  });
  const nest = await buildNestCatalogApp(database, 'admin');
  try {
    const response = await request(nest.app.getHttpServer())
      .post(`/api/v1/recipes/${recipe.id}/verify`)
      .set(headers)
      .set(queueVersionedMutation(database, recipe.id))
      .send({
        ingredients: [
          {
            extractedName: 'User corrected flour',
            rawMaterialName: 'User corrected flour',
            quantity: 2,
            rawSrcUnit: 'kg',
            baseUnit: 'g',
            baseUnitAmount: 2000,
          },
        ],
      });
    assert.equal(response.status, 200);
    assert.equal(
      readTestResponseField(response.body, 'recipe', 'status'),
      'verified',
    );
    assert.equal(
      database.onlyCallTo('update', 'recipes').set?.status,
      'verified',
    );
    assert.deepEqual(
      database.onlyCallTo('insert', 'recipeIngredients').values,
      [
        {
          shopId: SHOP_ID,
          recipeId: recipe.id,
          inventoryItemId: null,
          generalPriceId: null,
          extractedName: 'User corrected flour',
          rawMaterialName: 'User corrected flour',
          quantity: '2.000',
          rawSrcUnit: 'kg',
          baseUnit: 'g',
          baseUnitAmount: '2000.000',
        },
      ],
    );
    assert.equal(
      database.calls.every((call) => call.inTransaction),
      true,
    );
    const [firstAudit] = nest.audits;
    assert.ok(firstAudit);
    assert.equal(firstAudit.eventType, 'RECIPE_VERIFIED');
    assert.equal(firstAudit.resourceId, recipe.id);
    assert.equal(
      (
        await request(nest.app.getHttpServer())
          .post(`/api/v1/recipes/${recipe.id}/verify`)
          .set(headers)
          .set(queueVersionedMutation(database, recipe.id, 101))
          .send({})
      ).status,
      409,
    );
    assert.equal(nest.audits.length, 1);
  } finally {
    await nest.close();
  }
});

test('direct inventory mutations are unregistered and leave storage untouched', async () => {
  const db = new FakeDb();
  const h = await buildNestCatalogApp(db, 'owner');
  try {
    const client = request(h.app.getHttpServer());
    const create = await client
      .post('/api/v1/inventory')
      .set(headers)
      .send({ baseUnitAmount: null });
    const edit = await client
      .patch('/api/v1/inventory/invalid-id')
      .set(headers)
      .send({ currentQuantity: 'invalid' });
    const remove = await client
      .delete('/api/v1/inventory/invalid-id')
      .set(headers);
    for (const response of [create, edit, remove])
      assert.equal(response.status, 404);
    assert.deepEqual(db.calls, []);
    assert.deepEqual(h.audits, []);
  } finally {
    await h.close();
  }
});
