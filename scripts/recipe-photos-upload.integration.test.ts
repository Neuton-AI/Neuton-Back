import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import request from 'supertest';
import sharp from 'sharp';
import * as schema from '../src/db/schema/index.js';
import { buildNestCatalogApp, SHOP_ID } from './support/nestCatalogApp.js';
import {
  expireStagedRecipePhotos,
  STAGED_PHOTO_TTL_MS,
  type RecipePhotoStorageDeps,
} from '../src/modules/recipes/recipe-photos.persistence.js';
import { uploadPolicy } from '../src/lib/uploadPolicy.js';

const databaseUrl = testDatabaseUrl;

function createMemoryPhotoStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const uploadTargets = new Map<string, string>();
  const storage: RecipePhotoStorageDeps = {
    createPresignedUploadUrl: async (key, contentType) => {
      const url = `https://r2.test/put/${encodeURIComponent(key)}?ct=${encodeURIComponent(contentType)}`;
      uploadTargets.set(url, key);
      return url;
    },
    createPresignedDownloadUrl: async (key) => `https://r2.test/get/${encodeURIComponent(key)}`,
    getObjectMetadata: async (key) => {
      const object = objects.get(key);
      if (!object) throw new Error('NotFound');
      return { byteSize: object.bytes.byteLength, contentType: object.contentType };
    },
    getObjectBytes: async (key) => {
      const object = objects.get(key);
      if (!object) throw new Error('NotFound');
      return object.bytes;
    },
    putPreviewBytes: async (key, bytes) => {
      objects.set(key, { bytes: new Uint8Array(bytes), contentType: 'image/webp' });
    },
  };
  const putByUrl = (uploadUrl: string, bytes: Uint8Array, contentType: string) => {
    const key = uploadTargets.get(uploadUrl);
    assert.ok(key, 'expected presigned key for uploadUrl');
    objects.set(key, { bytes: new Uint8Array(bytes), contentType });
    return key;
  };
  return { objects, storage, putByUrl };
}

test('recipe photo staging validates image formats, retries idempotently, enforces scope, and expires unused uploads', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30_000,
}, async () => {
  const namespace = `photo_stage_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(databaseUrl!, {
    max: 3,
    onnotice() {},
    connection: { search_path: namespace },
  });
  let editorApp: Awaited<ReturnType<typeof buildNestCatalogApp>> | undefined;
  let memberApp: Awaited<ReturnType<typeof buildNestCatalogApp>> | undefined;

  try {
    await connection.unsafe(`
      CREATE SCHEMA ${namespace};
      CREATE TABLE ${namespace}.shops (LIKE public.shops INCLUDING ALL);
      CREATE TABLE ${namespace}.users (LIKE public.users INCLUDING ALL);
      CREATE TABLE ${namespace}.categories (LIKE public.categories INCLUDING ALL);
      CREATE TABLE ${namespace}.inventory_items (LIKE public.inventory_items INCLUDING ALL);
      CREATE TABLE ${namespace}.recipes (LIKE public.recipes INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_ingredients (LIKE public.recipe_ingredients INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_photos (LIKE public.recipe_photos INCLUDING ALL);
      CREATE TABLE ${namespace}.storage_object_deletions (LIKE public.storage_object_deletions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_versions (LIKE public.document_versions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_mutations (LIKE public.document_mutations INCLUDING ALL);
      ALTER TABLE ${namespace}.recipe_photos ADD FOREIGN KEY (recipe_id) REFERENCES ${namespace}.recipes(id) ON DELETE CASCADE;
    `);

    const otherShopId = randomUUID();
    const recipeId = randomUUID();
    const secondRecipeId = randomUUID();
    const otherShopRecipeId = randomUUID();
    await connection`INSERT INTO shops(country_code, id, name, slug) VALUES
      ('ES', ${SHOP_ID}, 'Photo shop', ${SHOP_ID}),
      ('ES', ${otherShopId}, 'Other shop', ${otherShopId})`;
    await connection`INSERT INTO recipes(id, shop_id, name, status, is_active) VALUES
      (${recipeId}, ${SHOP_ID}, 'Croissant', 'verified', true),
      (${secondRecipeId}, ${SHOP_ID}, 'Brioche', 'verified', true),
      (${otherShopRecipeId}, ${otherShopId}, 'Foreign Tart', 'verified', true)`;

    const database = drizzle(connection, { schema });
    const memory = createMemoryPhotoStorage();
    let clockMs = Date.now();
    const clock = () => new Date(clockMs);

    editorApp = await buildNestCatalogApp(database, 'owner', {
      photoStorage: memory.storage,
      photoClock: clock,
    });
    memberApp = await buildNestCatalogApp(database, 'member', {
      photoStorage: memory.storage,
      photoClock: clock,
    });

    const authHeaders = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };
    const postEditor = (path: string, body?: Record<string, unknown>) =>
      request(editorApp!.app.getHttpServer())
        .post(`/api/v1${path}`)
        .set(authHeaders)
        .send(body ?? {});
    const postMember = (path: string, body?: Record<string, unknown>) =>
      request(memberApp!.app.getHttpServer())
        .post(`/api/v1${path}`)
        .set(authHeaders)
        .send(body ?? {});

    // Viewer/member without recipes.edit cannot presign or stage.
    const denied = await postMember(`/recipes/${recipeId}/photos/presign`, {
      photoId: randomUUID(),
      contentType: 'image/jpeg',
      byteSize: 1024,
    });
    assert.equal(denied.status, 403);

    // Cross-shop recipe is denied with 404.
    const crossShop = await postEditor(`/recipes/${otherShopRecipeId}/photos/presign`, {
      photoId: randomUUID(),
      contentType: 'image/jpeg',
      byteSize: 1024,
    });
    assert.equal(crossShop.status, 404);

    // Unsupported, empty, and oversized requests are rejected before upload.
    const unsupported = await postEditor(`/recipes/${recipeId}/photos/presign`, {
      photoId: randomUUID(),
      contentType: 'application/pdf',
      byteSize: 1024,
    });
    assert.equal(unsupported.status, 400);

    const empty = await postEditor(`/recipes/${recipeId}/photos/presign`, {
      photoId: randomUUID(),
      contentType: 'image/png',
      byteSize: 0,
    });
    assert.equal(empty.status, 400);

    const oversized = await postEditor(`/recipes/${recipeId}/photos/presign`, {
      photoId: randomUUID(),
      contentType: 'image/png',
      byteSize: uploadPolicy.maxFileBytes + 1,
    });
    assert.equal(oversized.status, 413);

    // Stage JPEG, PNG, WebP (and real iPhone HEIC when fixture env var is set).
    const fixtures: Array<{ label: string; contentType: string; bytes: Uint8Array; expectedPortrait?: boolean }> = [
      {
        label: 'jpeg',
        contentType: 'image/jpeg',
        bytes: await sharp({ create: { width: 80, height: 60, channels: 3, background: 'red' } })
          .jpeg().withMetadata({ orientation: 6 }).toBuffer(),
        expectedPortrait: true,
      },
      {
        label: 'png',
        contentType: 'image/png',
        bytes: await sharp({ create: { width: 120, height: 80, channels: 3, background: 'green' } }).png().toBuffer(),
      },
      {
        label: 'webp',
        contentType: 'image/webp',
        bytes: await sharp({ create: { width: 90, height: 90, channels: 3, background: 'blue' } }).webp().toBuffer(),
      },
    ];
    if (process.env.RECIPE_PHOTO_IPHONE_HEIC) {
      fixtures.push({
        label: 'heic',
        contentType: 'image/heic',
        bytes: await readFile(process.env.RECIPE_PHOTO_IPHONE_HEIC),
        expectedPortrait: true,
      });
    }

    const stagedIds: string[] = [];
    for (const fixture of fixtures) {
      const photoId = randomUUID();
      stagedIds.push(photoId);
      const presign = await postEditor(`/recipes/${recipeId}/photos/presign`, {
        photoId,
        contentType: fixture.contentType,
        byteSize: fixture.bytes.byteLength,
        originalFilename: `dish.${fixture.label}`,
      });
      assert.equal(presign.status, 200, fixture.label);
      assert.equal(presign.body.status, 'uploading');
      assert.ok(presign.body.uploadUrl);

      // Idempotent presign retry while still uploading returns an upload URL for the same photoId.
      const presignRetry = await postEditor(`/recipes/${recipeId}/photos/presign`, {
        photoId,
        contentType: fixture.contentType,
        byteSize: fixture.bytes.byteLength,
      });
      assert.equal(presignRetry.status, 200);
      assert.equal(presignRetry.body.status, 'uploading');

      const rawKey = memory.putByUrl(presignRetry.body.uploadUrl, fixture.bytes, fixture.contentType);
      const stage = await postEditor(`/recipes/${recipeId}/photos/${photoId}/stage`);
      assert.equal(stage.status, 200, `${fixture.label}: ${JSON.stringify(stage.body)}`);
      assert.equal(stage.body.status, 'ready');
      assert.equal(stage.body.contentType, 'image/webp');
      if (fixture.expectedPortrait) {
        assert.ok(stage.body.height > stage.body.width, `${fixture.label} should preserve portrait orientation`);
      }

      // Raw upload is queued for deletion once the normalized WebP rendition is stored.
      const queuedDeletions = await connection`SELECT storage_path FROM storage_object_deletions WHERE storage_path = ${rawKey}`;
      assert.equal(queuedDeletions.length, 1);

      // Staging retry and presign retry after ready are idempotent.
      const stageAgain = await postEditor(`/recipes/${recipeId}/photos/${photoId}/stage`);
      assert.equal(stageAgain.status, 200);
      assert.equal(stageAgain.body.status, 'ready');

      const presignAfterReady = await postEditor(`/recipes/${recipeId}/photos/presign`, {
        photoId,
        contentType: fixture.contentType,
        byteSize: fixture.bytes.byteLength,
      });
      assert.equal(presignAfterReady.status, 200);
      assert.equal(presignAfterReady.body.status, 'ready');
    }

    // Reusing a photoId on another recipe in the same shop is rejected.
    const crossRecipe = await postEditor(`/recipes/${secondRecipeId}/photos/presign`, {
      photoId: stagedIds[0]!,
      contentType: 'image/jpeg',
      byteSize: 1024,
    });
    assert.equal(crossRecipe.status, 409);

    // Corrupt upload is rejected on stage and scheduled for raw cleanup.
    const corruptId = randomUUID();
    const corruptBytes = Buffer.from('not-a-valid-jpeg-payload');
    const corruptPresign = await postEditor(`/recipes/${recipeId}/photos/presign`, {
      photoId: corruptId,
      contentType: 'image/jpeg',
      byteSize: corruptBytes.byteLength,
    });
    assert.equal(corruptPresign.status, 200);
    const corruptKey = memory.putByUrl(corruptPresign.body.uploadUrl, corruptBytes, 'image/jpeg');
    const corruptStage = await postEditor(`/recipes/${recipeId}/photos/${corruptId}/stage`);
    assert.equal(corruptStage.status, 400);
    const corruptRows = await connection`SELECT id FROM recipe_photos WHERE id = ${corruptId}`;
    assert.equal(corruptRows.length, 0);
    const corruptDeletion = await connection`SELECT storage_path FROM storage_object_deletions WHERE storage_path = ${corruptKey}`;
    assert.equal(corruptDeletion.length, 1);

    // Mark the first staged photo as committed to verify expiry never touches committed photos.
    const committedId = stagedIds[0]!;
    await connection`UPDATE recipe_photos
      SET status = 'committed', position = 0, expires_at = NULL, committed_at = now()
      WHERE id = ${committedId}`;

    // Advance clock past TTL and expire unused staged photos.
    const expiredCount = await expireStagedRecipePhotos(database, {
      now: new Date(clockMs + STAGED_PHOTO_TTL_MS + 1000),
      traceId: 'test-expiry',
    });
    assert.equal(expiredCount, stagedIds.length - 1);

    const remainingRows = await connection`SELECT id, status FROM recipe_photos`;
    assert.deepEqual(remainingRows.map((row) => row.id), [committedId]);

    // Expired staged renditions were scheduled for deletion, while committed rendition was NOT.
    const committedPath = `${SHOP_ID}/recipe-photos/${recipeId}/${committedId}/photo.webp`;
    const committedDeletion = await connection`SELECT storage_path FROM storage_object_deletions WHERE storage_path = ${committedPath}`;
    assert.equal(committedDeletion.length, 0);
    const expiredPath = `${SHOP_ID}/recipe-photos/${recipeId}/${stagedIds[1]!}/photo.webp`;
    const expiredDeletion = await connection`SELECT storage_path FROM storage_object_deletions WHERE storage_path = ${expiredPath}`;
    assert.equal(expiredDeletion.length, 1);
  } finally {
    await editorApp?.close();
    await memberApp?.close();
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await connection.end();
  }
});
