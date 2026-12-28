import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import sharp from 'sharp';
import request from 'supertest';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { StorageCleanupDispatcher } from '../src/lib/storageCleanup.js';
import type { RecipePhotoStorageDeps } from '../src/modules/recipes/recipe-photos.persistence.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { USER_ID } from './support/catalogApp.js';
import { buildNestCatalogApp, SHOP_ID } from './support/nestCatalogApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const databaseUrl = testDatabaseUrl;
const galleryPhotosSchema = z.array(
  z.looseObject({ id: z.string(), position: z.number() }),
);

function readGalleryPhotos(body: unknown) {
  return galleryPhotosSchema.parse(
    readTestResponseField(body, 'recipe', 'photos'),
  );
}

function createMemoryStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const uploadTargets = new Map<string, string>();
  const deletedKeys: string[] = [];
  let downloadSeq = 0;

  const storage: RecipePhotoStorageDeps = {
    createPresignedUploadUrl: (key) => {
      const url = `https://r2.test/put/${encodeURIComponent(key)}`;
      uploadTargets.set(url, key);
      return Promise.resolve(url);
    },
    createPresignedDownloadUrl: (key) => {
      downloadSeq += 1;
      return Promise.resolve(
        `https://r2.test/get/${encodeURIComponent(key)}?sig=${downloadSeq}`,
      );
    },
    getObjectMetadata: (key) => {
      const object = objects.get(key);
      if (!object) throw new Error('NotFound');
      return Promise.resolve({
        byteSize: object.bytes.byteLength,
        contentType: object.contentType,
      });
    },
    getObjectBytes: (key) => {
      const object = objects.get(key);
      if (!object) throw new Error('NotFound');
      return Promise.resolve(object.bytes);
    },
    putPreviewBytes: (key, bytes) => {
      objects.set(key, {
        bytes: new Uint8Array(bytes),
        contentType: 'image/webp',
      });
      return Promise.resolve();
    },
  };

  const putByUrl = (
    uploadUrl: string,
    bytes: Uint8Array,
    contentType: string,
  ) => {
    const key = uploadTargets.get(uploadUrl);
    assert.ok(key);
    objects.set(key, { bytes: new Uint8Array(bytes), contentType });
    return key;
  };

  const deleteObject = (key: string) =>
    asyncTestResult(() => {
      deletedKeys.push(key);
      objects.delete(key);
    });

  return { objects, deletedKeys, storage, putByUrl, deleteObject };
}

test('recipe gallery commits atomically, enforces capacity and replay idempotency, syncs previews, and authorizes reads', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30_000,
}, async () => {
  const namespace = `photo_gallery_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(databaseUrl), {
    max: 4,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  let editorApp: Awaited<ReturnType<typeof buildNestCatalogApp>> | undefined;
  let viewerApp: Awaited<ReturnType<typeof buildNestCatalogApp>> | undefined;

  try {
    await connection.unsafe(`
      CREATE SCHEMA ${namespace};
      CREATE TABLE ${namespace}.shops (LIKE public.shops INCLUDING ALL);
      CREATE TABLE ${namespace}.users (LIKE public.users INCLUDING ALL);
      CREATE TABLE ${namespace}.shop_members (LIKE public.shop_members INCLUDING ALL);
      CREATE TABLE ${namespace}.categories (LIKE public.categories INCLUDING ALL);
      CREATE TABLE ${namespace}.inventory_items (LIKE public.inventory_items INCLUDING ALL);
      CREATE TABLE ${namespace}.recipes (LIKE public.recipes INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_ingredients (LIKE public.recipe_ingredients INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_photos (LIKE public.recipe_photos INCLUDING ALL);
      CREATE TABLE ${namespace}.general_prices (LIKE public.general_prices INCLUDING ALL);
      CREATE TABLE ${namespace}.media_uploads (LIKE public.media_uploads INCLUDING ALL);
      CREATE TABLE ${namespace}.storage_object_deletions (LIKE public.storage_object_deletions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_versions (LIKE public.document_versions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_mutations (LIKE public.document_mutations INCLUDING ALL);
      CREATE TRIGGER recipe_document_version AFTER INSERT OR UPDATE OR DELETE ON ${namespace}.recipes
        FOR EACH ROW EXECUTE FUNCTION public.track_document_version('recipe');
      ALTER TABLE ${namespace}.recipe_photos ADD FOREIGN KEY (recipe_id) REFERENCES ${namespace}.recipes(id) ON DELETE CASCADE;
    `);

    const otherShopId = randomUUID();
    const recipeId = randomUUID();
    const otherRecipeId = randomUUID();
    const otherShopRecipeId = randomUUID();

    await connection`INSERT INTO users(id, email) VALUES (${USER_ID}, 'chef@neuton.test')`;
    await connection`INSERT INTO shops(country_code, id, name, slug) VALUES
      ('ES', ${SHOP_ID}, 'Bakery', ${SHOP_ID}),
      ('ES', ${otherShopId}, 'Foreign Bakery', ${otherShopId})`;
    await connection`INSERT INTO shop_members(shop_id, user_id, role) VALUES (${SHOP_ID}, ${USER_ID}, 'member')`;
    await connection`INSERT INTO recipes(id, shop_id, name, status, is_active) VALUES
      (${recipeId}, ${SHOP_ID}, 'Sourdough Loaf', 'verified', true),
      (${otherRecipeId}, ${SHOP_ID}, 'Baguette', 'verified', true),
      (${otherShopRecipeId}, ${otherShopId}, 'Foreign Loaf', 'verified', true)`;

    const database = drizzle(connection, { schema });
    const memory = createMemoryStorage();
    editorApp = await buildNestCatalogApp(database, 'owner', {
      photoStorage: memory.storage,
    });
    viewerApp = await buildNestCatalogApp(database, 'member', {
      photoStorage: memory.storage,
    });

    const authHeaders = {
      cookie: '__Host-neuton-session=test',
      'x-shop-id': SHOP_ID,
    };
    const editorApi = request(editorApp.app.getHttpServer());
    const viewerApi = request(viewerApp.app.getHttpServer());

    const jpegBytes = await sharp({
      create: { width: 64, height: 48, channels: 3, background: 'orange' },
    })
      .jpeg()
      .toBuffer();

    const stageNewPhoto = async (targetRecipeId: string) => {
      const photoId = randomUUID();
      const presign = await editorApi
        .post(`/api/v1/recipes/${targetRecipeId}/photos/presign`)
        .set(authHeaders)
        .send({
          photoId,
          contentType: 'image/jpeg',
          byteSize: jpegBytes.byteLength,
        });
      assert.equal(presign.status, 200);
      memory.putByUrl(
        z.string().parse(readTestResponseField(presign.body, 'uploadUrl')),
        jpegBytes,
        'image/jpeg',
      );
      const stage = await editorApi
        .post(`/api/v1/recipes/${targetRecipeId}/photos/${photoId}/stage`)
        .set(authHeaders)
        .send({});
      assert.equal(stage.status, 200);
      return photoId;
    };

    const currentVersion = async () => {
      const [row] =
        await connection`SELECT updated_at FROM document_versions WHERE shop_id = ${SHOP_ID} AND kind = 'recipe' AND id = ${recipeId}`;
      return Number(requireTestValue(row).updated_at);
    };

    let version = await currentVersion();
    const patchRecipe = (
      body: Record<string, unknown>,
      options: {
        mutationId?: string;
        baseVersion?: number;
        nextVersion?: number;
        asViewer?: boolean;
      } = {},
    ) => {
      const base = options.baseVersion ?? version;
      const next = options.nextVersion ?? base + 1;
      const client = options.asViewer ? viewerApi : editorApi;
      return client
        .patch(`/api/v1/recipes/${recipeId}`)
        .set({
          ...authHeaders,
          'x-sync-id': options.mutationId ?? randomUUID(),
          'x-sync-base-version': String(base),
          'x-sync-version': String(next),
        })
        .send(body);
    };

    // 1. Add 3 staged photos in order; first becomes default preview.
    const p1 = await stageNewPhoto(recipeId);
    const p2 = await stageNewPhoto(recipeId);
    const p3 = await stageNewPhoto(recipeId);

    const addThreeMutationId = randomUUID();
    const addThree = await patchRecipe(
      { gallery: { addPhotoIds: [p1, p2, p3] } },
      { mutationId: addThreeMutationId },
    );
    assert.equal(addThree.status, 200, JSON.stringify(addThree.body));
    const addedPhotos = readGalleryPhotos(addThree.body);
    assert.deepEqual(
      addedPhotos.map((photo) => photo.id),
      [p1, p2, p3],
    );
    assert.deepEqual(
      addedPhotos.map((photo) => photo.position),
      [0, 1, 2],
    );
    assert.equal(
      readTestResponseField(addThree.body, 'recipe', 'previewPhotoId'),
      p1,
    );
    assert.equal(
      'url' in requireTestValue(addedPhotos.at(0)),
      false,
      'snapshots must not embed expiring URLs',
    );

    // Replay the exact same committed mutation ID (lost-response recovery).
    const replay = await patchRecipe(
      { gallery: { addPhotoIds: [p1, p2, p3] } },
      {
        mutationId: addThreeMutationId,
        baseVersion: version,
        nextVersion: version + 1,
      },
    );
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, addThree.body);
    version += 1;

    // 2. Viewer without recipes.edit cannot modify the gallery.
    const viewerEdit = await patchRecipe(
      { gallery: { previewPhotoId: p2 } },
      { asViewer: true },
    );
    assert.equal(viewerEdit.status, 403);

    // 3. Cross-recipe staged photo cannot be attached to this recipe.
    const otherRecipePhoto = await stageNewPhoto(otherRecipeId);
    const crossAttach = await patchRecipe({
      gallery: { addPhotoIds: [otherRecipePhoto] },
    });
    assert.equal(crossAttach.status, 400);

    // 4. Add a 4th photo and explicitly choose p2 as preview.
    const p4 = await stageNewPhoto(recipeId);
    const addFourth = await patchRecipe({
      gallery: { addPhotoIds: [p4], previewPhotoId: p2 },
    });
    assert.equal(addFourth.status, 200);
    assert.equal(
      readTestResponseField(addFourth.body, 'recipe', 'previewPhotoId'),
      p2,
    );
    assert.equal(
      readTestResponseField(addFourth.body, 'recipe', 'photos', 'length'),
      4,
    );
    version += 1;

    // 5. Concurrent fifth-photo upload from two devices against the same base version.
    const p5a = await stageNewPhoto(recipeId);
    const p5b = await stageNewPhoto(recipeId);
    const [firstFifth, secondFifth] = await Promise.all([
      patchRecipe(
        { gallery: { addPhotoIds: [p5a] } },
        { baseVersion: version, nextVersion: version + 1 },
      ),
      patchRecipe(
        { gallery: { addPhotoIds: [p5b] } },
        { baseVersion: version, nextVersion: version + 2 },
      ),
    ]);
    const firstFifthConflict = readTestResponseField(
      firstFifth.body,
      'syncConflict',
    );
    const winner = firstFifthConflict ? secondFifth : firstFifth;
    const loser = firstFifthConflict ? firstFifth : secondFifth;
    assert.equal(winner.status, 200);
    assert.equal(
      readTestResponseField(winner.body, 'recipe', 'photos', 'length'),
      5,
    );
    assert.equal(loser.status, 200);
    assert.equal(readTestResponseField(loser.body, 'syncConflict'), true);
    version = await currentVersion();

    // Rebased retry of the losing 5th photo against the now-full 5-photo gallery gets 409 RECIPE_GALLERY_FULL.
    const losingPhotoId = firstFifthConflict ? p5a : p5b;
    const winningPhotoId = firstFifthConflict ? p5b : p5a;
    const fullReject = await patchRecipe({
      gallery: { addPhotoIds: [losingPhotoId] },
    });
    assert.equal(fullReject.status, 409);
    assert.equal(
      readTestResponseField(fullReject.body, 'error', 'code'),
      'RECIPE_GALLERY_FULL',
    );

    // Committed gallery remains intact at 5 photos after the rejected 6th addition.
    const detailAfterReject = await viewerApi
      .get(`/api/v1/recipes/${recipeId}`)
      .set(authHeaders);
    assert.equal(detailAfterReject.status, 200);
    assert.deepEqual(
      readGalleryPhotos(detailAfterReject.body).map((photo) => photo.id),
      [p1, p2, p3, p4, winningPhotoId],
    );
    assert.equal(
      readTestResponseField(detailAfterReject.body, 'recipe', 'previewPhotoId'),
      p2,
    );

    // 6. Five-photo gallery coexists independently with a five-source extraction upload on the same recipe.
    const fiveSources = Array.from({ length: 5 }, (_, index) => ({
      sourceId: randomUUID(),
      storagePath: `${SHOP_ID}/recipes/source-${index}.jpg`,
      contentType: 'image/jpeg',
      originalFilename: `page-${index + 1}.jpg`,
      byteSize: 1024,
    }));
    await connection`INSERT INTO media_uploads(shop_id, kind, sources, recipe_id)
      VALUES (${SHOP_ID}, 'recipe', ${JSON.stringify(fiveSources)}::jsonb, ${recipeId})`;

    // 7. At capacity (5 photos), remove the selected preview (p2) and add losingPhotoId in the same mutation.
    // Preview falls back to the earliest remaining photo (p1), and p2 is scheduled for object cleanup.
    const replaceAtCap = await patchRecipe({
      gallery: { removePhotoIds: [p2], addPhotoIds: [losingPhotoId] },
    });
    assert.equal(replaceAtCap.status, 200, JSON.stringify(replaceAtCap.body));
    const replacedPhotos = readGalleryPhotos(replaceAtCap.body);
    assert.deepEqual(
      replacedPhotos.map((photo) => photo.id),
      [p1, p3, p4, winningPhotoId, losingPhotoId],
    );
    assert.deepEqual(
      replacedPhotos.map((photo) => photo.position),
      [0, 1, 2, 3, 4],
    );
    assert.equal(
      readTestResponseField(replaceAtCap.body, 'recipe', 'previewPhotoId'),
      p1,
    );
    version += 1;

    // Drain cleanup outbox and verify removed p2 rendition is deleted while committed p1 rendition stays intact.
    const p2Path = `${SHOP_ID}/recipe-photos/${recipeId}/${p2}/photo.webp`;
    const p1Path = `${SHOP_ID}/recipe-photos/${recipeId}/${p1}/photo.webp`;
    const dispatcher = new StorageCleanupDispatcher({
      db: database,
      deleteObject: memory.deleteObject,
      log: new LoggerImpl({ write: () => undefined }, {}, 'error'),
    });
    await dispatcher.drain();
    assert.ok(memory.deletedKeys.includes(p2Path));
    assert.equal(memory.objects.has(p2Path), false);
    assert.equal(memory.objects.has(p1Path), true);

    // 8. Incremental sync changes + snapshot download + catalog list expose ordered gallery and preview.
    const changes = await viewerApi
      .post('/api/v1/sync/changes')
      .set(authHeaders)
      .send({});
    assert.equal(changes.status, 200);
    assert.ok(
      z
        .array(z.object({ kind: z.string(), id: z.string() }))
        .parse(readTestResponseField(changes.body, 'documents'))
        .some((doc) => doc.kind === 'recipe' && doc.id === recipeId),
    );

    const snapshot = await viewerApi
      .get(`/api/v1/recipes/${recipeId}`)
      .set({ ...authHeaders, 'x-sync-snapshot': 'true' });
    assert.equal(snapshot.status, 200);
    assert.equal(readTestResponseField(snapshot.body, 'syncVersion'), version);
    assert.equal(
      readTestResponseField(snapshot.body, 'recipe', 'previewPhotoId'),
      p1,
    );
    assert.equal(
      readTestResponseField(snapshot.body, 'recipe', 'photos', 'length'),
      5,
    );

    const catalog = await viewerApi.get('/api/v1/recipes').set(authHeaders);
    assert.equal(catalog.status, 200);
    const recipes = z
      .array(
        z.object({
          id: z.string(),
          previewPhotoId: z.string().nullable(),
          photos: galleryPhotosSchema,
        }),
      )
      .parse(readTestResponseField(catalog.body, 'recipes'));
    const catalogRecipe = requireTestValue(
      recipes.find((row) => row.id === recipeId),
    );
    assert.equal(catalogRecipe.previewPhotoId, p1);
    assert.equal(catalogRecipe.photos.length, 5);

    // 9. Authorized viewer can obtain and refresh signed display URLs; cross-recipe/uncommitted/cross-shop denied.
    const download1 = await viewerApi
      .post(`/api/v1/recipes/${recipeId}/photos/${p1}/download-url`)
      .set(authHeaders)
      .send({});
    assert.equal(download1.status, 200);
    assert.ok(
      z
        .string()
        .parse(readTestResponseField(download1.body, 'url'))
        .includes(encodeURIComponent(p1Path)),
    );
    assert.equal(readTestResponseField(download1.body, 'expiresIn'), 3600);

    const download2 = await viewerApi
      .post(`/api/v1/recipes/${recipeId}/photos/${p1}/download-url`)
      .set(authHeaders)
      .send({});
    assert.equal(download2.status, 200);
    assert.notEqual(
      readTestResponseField(download2.body, 'url'),
      readTestResponseField(download1.body, 'url'),
      'refresh issues a fresh signed URL',
    );

    // Uncommitted photo, cross-recipe photo, and cross-shop recipe are denied with 404.
    const uncommittedDownload = await viewerApi
      .post(
        `/api/v1/recipes/${otherRecipeId}/photos/${otherRecipePhoto}/download-url`,
      )
      .set(authHeaders)
      .send({});
    assert.equal(uncommittedDownload.status, 404);

    const wrongRecipeDownload = await viewerApi
      .post(`/api/v1/recipes/${otherRecipeId}/photos/${p1}/download-url`)
      .set(authHeaders)
      .send({});
    assert.equal(wrongRecipeDownload.status, 404);

    const crossShopDownload = await viewerApi
      .post(`/api/v1/recipes/${otherShopRecipeId}/photos/${p1}/download-url`)
      .set(authHeaders)
      .send({});
    assert.equal(crossShopDownload.status, 404);

    // 10. Removing all photos clears previewPhotoId back to null.
    const clearAll = await patchRecipe({
      gallery: { removePhotoIds: [p1, p3, p4, winningPhotoId, losingPhotoId] },
    });
    assert.equal(clearAll.status, 200);
    assert.deepEqual(
      readTestResponseField(clearAll.body, 'recipe', 'photos'),
      [],
    );
    assert.equal(
      readTestResponseField(clearAll.body, 'recipe', 'previewPhotoId'),
      null,
    );
  } finally {
    await editorApp?.close();
    await viewerApp?.close();
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await connection.end();
  }
});
