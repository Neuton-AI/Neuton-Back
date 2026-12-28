import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { CategoriesService } from '../src/modules/categories/categories.service.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { recipeSchema } from '../src/modules/recipes/contracts.js';
import { RecipeService } from '../src/modules/recipes/recipe.service.js';
import { TEST_SHOP, USER_ID } from './support/catalogApp.js';
import { buildNestCatalogApp, SHOP_ID } from './support/nestCatalogApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const databaseUrl = testDatabaseUrl;

test('Nest catalog SQL isolates shops and applies inventory and recipe lifecycle filters', {
  skip: skipWithoutDisposableDatabase,
  // The PostgreSQL time zone lookup can take several seconds per recipe creation on Windows.
  timeout: 120_000,
}, async () => {
  const namespace = `catalog_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(databaseUrl), {
    max: 2,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  let app: Awaited<ReturnType<typeof buildNestCatalogApp>> | undefined;
  try {
    await connection.unsafe(`CREATE SCHEMA ${namespace};
      CREATE TABLE ${namespace}.shops (LIKE public.shops INCLUDING ALL);
      CREATE TABLE ${namespace}.shop_billing (LIKE public.shop_billing INCLUDING ALL);
      CREATE TABLE ${namespace}.receipt_usage_periods (LIKE public.receipt_usage_periods INCLUDING ALL);
      CREATE TABLE ${namespace}.document_usage (LIKE public.document_usage INCLUDING ALL);
      CREATE TABLE ${namespace}.categories (LIKE public.categories INCLUDING ALL);
      CREATE TABLE ${namespace}.inventory_items (LIKE public.inventory_items INCLUDING ALL);
      CREATE TABLE ${namespace}.recipes (LIKE public.recipes INCLUDING ALL);
      CREATE TABLE ${namespace}.document_versions (LIKE public.document_versions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_mutations (LIKE public.document_mutations INCLUDING ALL);
      CREATE TRIGGER recipe_document_version AFTER INSERT OR UPDATE OR DELETE ON ${namespace}.recipes
        FOR EACH ROW EXECUTE FUNCTION public.track_document_version('recipe');
      CREATE TABLE ${namespace}.recipe_ingredients (LIKE public.recipe_ingredients INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_photos (LIKE public.recipe_photos INCLUDING ALL);
      CREATE TABLE ${namespace}.general_prices (LIKE public.general_prices INCLUDING ALL);
      CREATE TABLE ${namespace}.media_uploads (LIKE public.media_uploads INCLUDING ALL);
      CREATE TABLE ${namespace}.storage_object_deletions (LIKE public.storage_object_deletions INCLUDING ALL);
      CREATE TABLE ${namespace}.orders (LIKE public.orders INCLUDING ALL);
      CREATE TABLE ${namespace}.order_items (LIKE public.order_items INCLUDING ALL);
      ALTER TABLE ${namespace}.order_items ADD FOREIGN KEY (order_id) REFERENCES ${namespace}.orders(id) ON DELETE CASCADE;
      ALTER TABLE ${namespace}.order_items ADD FOREIGN KEY (recipe_id) REFERENCES ${namespace}.recipes(id) ON DELETE RESTRICT;
      ALTER TABLE ${namespace}.recipe_ingredients ADD FOREIGN KEY (recipe_id) REFERENCES ${namespace}.recipes(id) ON DELETE CASCADE;
      ALTER TABLE ${namespace}.media_uploads ADD FOREIGN KEY (recipe_id) REFERENCES ${namespace}.recipes(id) ON DELETE CASCADE;`);
    const foreignShop = randomUUID();
    await connection`INSERT INTO shops(country_code, id,name,slug) VALUES ('ES', ${SHOP_ID},'Catalog shop',${SHOP_ID})`;
    await connection`INSERT INTO categories(shop_id,name) VALUES
      (${SHOP_ID},'Zulu'),(${foreignShop},'Foreign'),(${SHOP_ID},'Alpha')`;
    await connection`INSERT INTO inventory_items
      (shop_id,name,raw_material_name,unit,base_unit,base_unit_amount,base_unit_cost,current_quantity,reorder_level,is_active)
      VALUES
      (${SHOP_ID},'Threshold','flour','kg','g',1000,0.01,2,2,true),
      (${SHOP_ID},'No threshold','flour','kg','g',1000,0.01,0,null,true),
      (${SHOP_ID},'Inactive','flour','kg','g',1000,0.01,0,1,false),
      (${foreignShop},'Foreign','flour','kg','g',1000,0.01,0,1,true)`;
    const database = drizzle(connection, { schema });
    app = await buildNestCatalogApp(database, 'member');
    const get = (path: string) =>
      request(requireTestValue(app).app.getHttpServer())
        .get(`/api/v1${path}`)
        .set({ cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID });
    const categories = await get('/categories');
    assert.equal(categories.status, 200);
    const categoryRows = z
      .array(z.object({ name: z.string() }))
      .parse(readTestResponseField(categories.body, 'categories'));
    assert.deepEqual(
      categoryRows.map((row) => row.name),
      ['Alpha', 'Zulu'],
    );
    const inventoryRows = (response: { body: unknown }) =>
      z
        .array(z.object({ name: z.string(), isLowStock: z.boolean() }))
        .parse(readTestResponseField(response.body, 'items'));
    const names = (response: { body: unknown }) =>
      inventoryRows(response).map((row) => row.name);
    const inventory = await get('/inventory');
    assert.equal(inventory.status, 200);
    assert.deepEqual(names(inventory), ['No threshold', 'Threshold']);
    assert.deepEqual(
      inventoryRows(inventory).map((row) => row.isLowStock),
      [false, true],
    );
    assert.deepEqual(names(await get('/inventory?search=No%20ThResHold')), [
      'No threshold',
    ]);
    assert.deepEqual(names(await get('/inventory?lowStockOnly=true')), [
      'Threshold',
    ]);
    assert.deepEqual(
      names(await get('/inventory?includeInactive=true&lowStockOnly=true')),
      ['Inactive', 'Threshold'],
    );
    // False must keep the active-only filter; a nonempty string is not a true flag.
    assert.deepEqual(names(await get('/inventory?includeInactive=false')), [
      'No threshold',
      'Threshold',
    ]);

    const verifiedId = randomUUID();
    const draftId = randomUUID();
    const inactiveId = randomUUID();
    const foreignId = randomUUID();
    await connection`INSERT INTO recipes(id,shop_id,name,status,is_active) VALUES
      (${verifiedId},${SHOP_ID},'Verified','verified',true),
      (${draftId},${SHOP_ID},'Draft','unverified',true),
      (${inactiveId},${SHOP_ID},'Inactive','verified',false),
      (${foreignId},${foreignShop},'Foreign','verified',true)`;
    const [ownedItem] = await connection<
      { id: string }[]
    >`SELECT id FROM inventory_items WHERE shop_id=${SHOP_ID} AND name='Threshold'`;
    for (const recipeId of [verifiedId, draftId, inactiveId]) {
      await connection`INSERT INTO recipe_ingredients
        (shop_id,recipe_id,inventory_item_id,extracted_name,raw_material_name,raw_src_unit,quantity,base_unit,base_unit_amount)
        VALUES (${SHOP_ID},${recipeId},${requireTestValue(ownedItem).id},'Reviewed flour','flour','g',100,'g',100)`;
    }
    const recipeNames = (response: { body: unknown }) =>
      z
        .array(z.object({ name: z.string() }))
        .parse(readTestResponseField(response.body, 'recipes'))
        .map((row) => row.name);
    assert.deepEqual(recipeNames(await get('/recipes')), ['Verified']);
    assert.deepEqual(
      recipeNames(await get('/recipes?includeUnverified=true')),
      ['Draft', 'Verified'],
    );
    assert.deepEqual(
      recipeNames(
        await get('/recipes?includeInactive=true&includeUnverified=true'),
      ),
      ['Draft', 'Inactive', 'Verified'],
    );
    assert.deepEqual(
      recipeNames(await get('/recipes?includeUnverified=true&search=dRaFt')),
      ['Draft'],
    );
    const draft = await get(`/recipes/${draftId}`);
    assert.equal(
      draft.status,
      200,
      'unverified recipes remain available for review',
    );
    assert.equal(
      readTestResponseField(
        draft.body,
        'recipe',
        'costing',
        'ingredients',
        0,
        'extractedName',
      ),
      'Reviewed flour',
    );
    assert.deepEqual(
      readTestResponseField(draft.body, 'recipe', 'sources'),
      [],
    );
    assert.equal((await get(`/recipes/${inactiveId}`)).status, 200);
    assert.equal((await get(`/recipes/${foreignId}`)).status, 404);

    const events: Record<string, unknown>[] = [];
    const actor: ActorContext = {
      shop: TEST_SHOP,
      user: { id: USER_ID, email: null, fullName: null, avatarUrl: null },
      role: 'owner',
      requestId: 'category-test',
      traceId: 'category-test',
      log: new LoggerImpl(
        {
          write: (_level, _message, meta) => {
            events.push(meta);
          },
        },
        {},
        'debug',
      ),
    };
    const service = app.app.get(CategoriesService);
    const effects: (() => Promise<void>)[] = [];
    await assert.rejects(
      database.transaction(async (tx) => {
        await service
          .inTransaction(tx, (effect) => effects.push(effect))
          .createCategory(actor, { name: 'Rollback category' });
        assert.equal(events.length, 0);
        throw new Error('rollback category transaction');
      }),
      /rollback category transaction/,
    );
    assert.equal(
      (
        await connection`SELECT count(*)::int AS count FROM categories WHERE name='Rollback category'`
      )[0]?.count,
      0,
    );
    assert.equal(events.length, 0);
    assert.equal(effects.length, 1);
    effects.length = 0;
    await database.transaction(async (tx) => {
      await service
        .inTransaction(tx, (effect) => effects.push(effect))
        .createCategory(actor, { name: 'Committed category' });
      assert.equal(events.length, 0);
    });
    assert.equal(events.length, 0);
    for (const effect of effects) await effect();
    assert.deepEqual(
      events.map((event) => event.event),
      ['category_created'],
    );

    events.length = 0;
    effects.length = 0;
    const recipeInput = recipeSchema.parse({
      name: 'Rollback recipe',
      ingredients: [
        {
          extractedName: 'User flour',
          rawMaterialName: 'User flour',
          quantity: 1,
          rawSrcUnit: 'kg',
        },
      ],
    });
    const recipeService = app.app.get(RecipeService);
    await assert.rejects(
      database.transaction(async (tx) => {
        await recipeService
          .inTransaction(tx, (effect) => effects.push(effect))
          .createRecipe(actor, recipeInput);
        assert.equal(requireTestValue(app).audits.length, 0);
        assert.equal(events.length, 0);
        throw new Error('rollback recipe transaction');
      }),
      /rollback recipe transaction/,
    );
    assert.equal(
      (
        await connection`SELECT count(*)::int AS count FROM recipes WHERE name='Rollback recipe'`
      )[0]?.count,
      0,
    );
    assert.equal(app.audits.length, 0);
    assert.equal(events.length, 0);
    effects.length = 0;
    await database.transaction(async (tx) => {
      await recipeService
        .inTransaction(tx, (effect) => effects.push(effect))
        .createRecipe(actor, {
          ...recipeInput,
          name: 'Committed recipe',
        });
      assert.equal(requireTestValue(app).audits.length, 0);
    });
    assert.equal(app.audits.length, 0);
    for (const effect of effects) await effect();
    assert.deepEqual(
      app.audits.map((audit) => audit.eventType),
      ['RECIPE_CREATED'],
    );
    assert.deepEqual(
      events.map((event) => event.event),
      ['recipe_created'],
    );

    const headers = {
      cookie: '__Host-neuton-session=test',
      'x-shop-id': SHOP_ID,
    };
    const member = request(app.app.getHttpServer());
    const draftPath = `/api/v1/recipes/${draftId}`;
    await member.post(`${draftPath}/archive`).set(headers).expect(403);
    await member
      .post('/api/v1/recipes')
      .set(headers)
      .send(recipeInput)
      .expect(403);
    await member
      .patch(draftPath)
      .set(headers)
      .send({ name: 'Unauthorized' })
      .expect(403);
    await member.post(`${draftPath}/verify`).set(headers).send({}).expect(403);
    const usage = { rawMaterialName: 'Flour', quantity: 1, rawSrcUnit: 'kg' };
    await member
      .post(`${draftPath}/barcode-price`)
      .set(headers)
      .send({ barcode: '12345678', ...usage })
      .expect(403);
    await member
      .post(`${draftPath}/manual-product`)
      .set(headers)
      .send({
        ...usage,
        name: 'Flour',
        price: 5,
        packageSize: 1,
        packageUnit: 'kg',
      })
      .expect(403);
    assert.equal(
      (await connection`SELECT count(*)::int AS count FROM general_prices`)[0]
        ?.count,
      0,
    );
    assert.equal(
      (await connection`SELECT name FROM recipes WHERE id=${draftId}`)[0]?.name,
      'Draft',
    );

    for (const role of ['admin', 'owner'] as const) {
      const editor = await buildNestCatalogApp(database, role);
      try {
        const api = request(editor.app.getHttpServer());
        const roleInventory = await api
          .get('/api/v1/inventory')
          .set(headers)
          .expect(200);
        assert.deepEqual(roleInventory.body, inventory.body);
        const created = await api
          .post('/api/v1/recipes')
          .set(headers)
          .send({ ...recipeInput, name: `${role} manual recipe` })
          .expect(201);
        const createdId = z
          .string()
          .parse(readTestResponseField(created.body, 'recipe', 'id'));
        const path = `/api/v1/recipes/${createdId}`;
        const mutationHeaders = async () => {
          const snapshot = await api
            .get(path)
            .set({ ...headers, 'x-sync-snapshot': 'true' })
            .expect(200);
          const base = z
            .number()
            .parse(readTestResponseField(snapshot.body, 'syncVersion'));
          return {
            ...headers,
            'x-sync-id': randomUUID(),
            'x-sync-version': String(base + 1),
            'x-sync-base-version': String(base),
          };
        };
        const editHeaders = await mutationHeaders();
        await api
          .patch(path)
          .set(editHeaders)
          .send({ description: 'Edited' })
          .expect(200);
        const verifyHeaders = await mutationHeaders();
        await api
          .post(`${path}/verify`)
          .set(verifyHeaders)
          .send({})
          .expect(200)
          .expect(({ body }) => {
            assert.equal(
              readTestResponseField(body, 'recipe', 'status'),
              'verified',
            );
            assert.equal(
              readTestResponseField(body, 'recipe', 'description'),
              'Edited',
            );
          });
      } finally {
        await editor.close();
      }
    }

    const orderId = randomUUID();
    await connection`INSERT INTO orders (id,shop_id,order_number,status,profit_snapshot)
      VALUES (${orderId},${SHOP_ID},1,'delivered',0)`;
    await connection`INSERT INTO order_items (shop_id,order_id,recipe_id,recipe_name,unit_price,cost_complete)
      VALUES (${SHOP_ID},${orderId},${verifiedId},'Original sales name',19,false)`;
    const admin = await buildNestCatalogApp(database, 'admin');
    try {
      const api = request(admin.app.getHttpServer());
      for (const id of [verifiedId, draftId]) {
        const storagePath = `${SHOP_ID}/recipes/${id}.jpg`;
        const previewPath = `${SHOP_ID}/recipes/${id}.webp`;
        const sources = [
          {
            sourceId: randomUUID(),
            storagePath,
            originalFilename: 'scan.jpg',
            contentType: 'image/jpeg',
            byteSize: 16,
            preview: {
              storagePath: previewPath,
              contentType: 'image/webp',
              width: 64,
              height: 64,
            },
          },
        ];
        await connection`UPDATE recipes SET image_url=${previewPath} WHERE id=${id}`;
        await connection`INSERT INTO media_uploads (id,shop_id,uploaded_by,kind,recipe_id,sources)
          VALUES (${randomUUID()},${SHOP_ID},${USER_ID},'recipe',${id},${JSON.stringify(sources)}::jsonb)`;
        const path = `/api/v1/recipes/${id}`;
        const snapshot = await api
          .get(path)
          .set({ ...headers, 'x-sync-snapshot': 'true' })
          .expect(200);
        const base = z
          .number()
          .parse(readTestResponseField(snapshot.body, 'syncVersion'));
        const archiveHeaders = {
          ...headers,
          'x-sync-id': randomUUID(),
          'x-sync-version': String(base + 1),
          'x-sync-base-version': String(base),
        };
        await api
          .post(`${path}/archive`)
          .set(archiveHeaders)
          .expect(200, { ok: true });
        const [archived] =
          await connection`SELECT updated_at, image_url FROM recipes WHERE id=${id}`;
        assert.ok(archived);
        assert.equal(archived.image_url, previewPath);
        await api
          .post(`${path}/archive`)
          .set(archiveHeaders)
          .expect(200, { ok: true });
        await api
          .post(`${path}/archive`)
          .set(archiveHeaders)
          .expect(200, { ok: true });
        assert.deepEqual(
          (await connection`SELECT updated_at FROM recipes WHERE id=${id}`)[0]
            ?.updated_at,
          archived.updated_at,
        );
        assert.deepEqual(
          (
            await connection`SELECT sources FROM media_uploads WHERE recipe_id=${id}`
          )[0]?.sources,
          sources,
        );
        await member
          .get(path)
          .set(headers)
          .expect(200)
          .expect(({ body }) => {
            assert.equal(
              readTestResponseField(body, 'recipe', 'isActive'),
              false,
            );
            assert.equal(
              readTestResponseField(
                body,
                'recipe',
                'costing',
                'ingredients',
                0,
                'extractedName',
              ),
              'Reviewed flour',
            );
            assert.equal(
              readTestResponseField(
                body,
                'recipe',
                'sources',
                0,
                'storagePath',
              ),
              storagePath,
            );
          });
      }
      const [history] =
        await connection`SELECT recipe_id, recipe_name, unit_price FROM order_items WHERE order_id=${orderId}`;
      assert.deepEqual(history, {
        recipe_id: verifiedId,
        recipe_name: 'Original sales name',
        unit_price: '19.00',
      });
      assert.equal(
        (
          await connection`SELECT count(*)::int AS count FROM storage_object_deletions`
        )[0]?.count,
        0,
      );
      assert.equal(
        admin.audits.filter((audit) => audit.eventType === 'RECIPE_ARCHIVED')
          .length,
        2,
      );
      assert.deepEqual(
        new Set(recipeNames(await get('/recipes?includeUnverified=true'))),
        new Set([
          'Committed recipe',
          'admin manual recipe',
          'owner manual recipe',
        ]),
      );
      const orderableNames = recipeNames(await get('/recipes'));
      assert.deepEqual(
        new Set(orderableNames),
        new Set(['admin manual recipe', 'owner manual recipe']),
      );
      await api
        .post(`/api/v1/recipes/${foreignId}/archive`)
        .set({
          ...headers,
          'x-sync-id': randomUUID(),
          'x-sync-version': '2',
          'x-sync-base-version': '1',
        })
        .expect(404);
    } finally {
      await admin.close();
    }
  } finally {
    await app?.close();
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await connection.end({ timeout: 5 });
  }
});
