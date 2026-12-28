import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import postgres from 'postgres';
import { AppError } from '../src/lib/errors.js';
import type { MediaJobData } from '../src/lib/queue.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

after(async () => {
  if (!testDatabaseUrl) return;
  const { sql } = await import('../src/db/client.js');
  await sql.end();
});

test('grouped presign reserves one shop slot and shares recipe capacity with manual creates', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const { db } = await import('../src/db/client.js');
  try {
    const { presignDocument, mediaUploadServices } = await import(
      '../src/lib/mediaUploads.js'
    );
    const { RecipePersistence } = await import(
      '../src/modules/recipes/recipe.persistence.js'
    );
    const { recipeSchema } = await import(
      '../src/modules/recipes/contracts.js'
    );
    const { readShopUsage } = await import(
      '../src/modules/billing/usage.persistence.js'
    );
    const shopId = randomUUID();
    const otherShopId = randomUUID();
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const orderId = randomUUID();
    await sql`insert into shops (country_code, id, name, slug, timezone) values
      ('ES', ${shopId}, 'Upload quota', ${shopId}, 'UTC'), ('ES', ${otherShopId}, 'Other shop', ${otherShopId}, 'UTC')`;
    await sql`insert into users (id, email) values
      (${userId}, ${`${userId}@example.test`}), (${otherUserId}, ${`${otherUserId}@example.test`})`;
    await sql`insert into recipes (shop_id, name, status)
      select ${shopId}, 'Existing recipe ' || i, 'verified' from generate_series(1, 4) i`;

    const deps = {
      ...mediaUploadServices,
      db,
      createPresignedUploadUrl: (path: string) => Promise.resolve(path),
    };
    const sources = [
      { originalFilename: 'front.jpg', contentType: 'image/jpeg', byteSize: 2 },
      { originalFilename: 'back.jpg', contentType: 'image/jpeg', byteSize: 2 },
    ];
    const presign = (body: unknown, selectedShop = shopId, actor = userId) =>
      presignDocument(deps, {
        body,
        shopId: selectedShop,
        userId: actor,
        currency: 'USD',
        role: 'owner',
      });

    const receipt = { clientRequestId: randomUUID(), kind: 'receipt', sources };
    const first = await presign(receipt);
    assert.deepEqual(await presign(receipt, shopId, otherUserId), first);
    assert.deepEqual(
      await presign({ uploadId: first.uploadId }, shopId, otherUserId),
      first,
    );
    assert.equal(first.sources.length, 2);
    await assert.rejects(presign(receipt, otherShopId), { statusCode: 404 });
    for (let i = 0; i < 9; i++) await presign({ kind: 'receipt', sources });
    const usage = await readShopUsage(db, shopId, new Date());
    assert.equal(usage.receipts.used, 0);
    assert.equal(usage.receipts.reserved, 10);
    assert.equal(
      (await readShopUsage(db, otherShopId, new Date())).receipts.reserved,
      0,
    );
    await assert.rejects(presign({ kind: 'receipt', sources }), {
      statusCode: 409,
      code: 'QUOTA_EXCEEDED',
      details: {
        resource: 'receipts',
        limit: 10,
        resetsAt: usage.receipts.resetsAt,
      },
    });
    assert.deepEqual(await presign(receipt), first);

    const recipes = new RecipePersistence();
    const imported = { clientRequestId: randomUUID(), kind: 'recipe', sources };
    const results = await Promise.allSettled([
      recipes.createRecipe(
        shopId,
        recipeSchema.parse({
          name: 'Manual',
          ingredients: [
            {
              extractedName: 'Flour',
              rawMaterialName: 'Flour',
              quantity: 1,
              rawSrcUnit: 'g',
            },
          ],
        }),
      ),
      presign(imported),
    ]);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    const error: unknown = rejected?.reason;
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'QUOTA_EXCEEDED');
    const current = await readShopUsage(db, shopId, new Date());
    assert.equal(current.recipes.used + current.recipes.reserved, 5);
    const [manual, scanned] = results;
    if (manual.status === 'fulfilled') {
      await recipes.archiveRecipe(shopId, manual.value.id);
      await presign(imported);
    } else {
      assert.equal(scanned.status, 'fulfilled');
    }
    assert.equal(
      (await presign(imported, shopId, otherUserId)).uploadId,
      imported.clientRequestId,
    );
    const final = await readShopUsage(db, shopId, new Date());
    assert.deepEqual(final.recipes, { limit: 5, used: 4, reserved: 1 });
    await assert.rejects(presign({ kind: 'recipe', sources }), {
      code: 'QUOTA_EXCEEDED',
    });
    const clientRequestId = randomUUID();
    await assert.rejects(
      presign({ clientRequestId, kind: 'order', orderId, sources }),
      { name: 'ZodError' },
    );
    await assert.rejects(
      presign({ clientRequestId, kind: 'product', sources }),
      { name: 'ZodError' },
    );
    await assert.rejects(
      presign({ clientRequestId, kind: 'receipt', orderId, sources }),
      { name: 'ZodError' },
    );
    const retiredUploads =
      await sql`select id from media_uploads where id = ${clientRequestId}`;
    assert.deepEqual([...retiredUploads], []);
    assert.deepEqual(await readShopUsage(db, shopId, new Date()), final);

    const insertKind = (
      kind: string,
    ) => sql`insert into media_uploads (shop_id, kind, sources)
      values (${shopId}, ${kind}, ${sql.json([{ storagePath: `${shopId}/test.jpg` }])}) returning kind`;
    for (const kind of ['product', 'order']) {
      await assert.rejects(insertKind(kind), {
        code: '23514',
        constraint_name: 'media_uploads_kind_check',
      });
    }
    for (const kind of ['receipt', 'recipe']) {
      const [saved] = await insertKind(kind);
      assert.equal(saved?.kind, kind);
    }
  } finally {
    await sql.end();
  }
});

for (const [plan, recipeLimit, receiptLimit] of [
  ['free', 5, 10],
  ['solo', 10, 25],
  ['team', 200, 100],
] as const) {
  test(`${plan} admits only one concurrent request for each last slot`, {
    skip: skipWithoutDisposableDatabase,
  }, async () => {
    const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
    const { db } = await import('../src/db/client.js');
    const { presignDocument, mediaUploadServices } = await import(
      '../src/lib/mediaUploads.js'
    );
    const { RecipePersistence } = await import(
      '../src/modules/recipes/recipe.persistence.js'
    );
    const { recipeSchema } = await import(
      '../src/modules/recipes/contracts.js'
    );
    const { readShopUsage, receiptPeriod } = await import(
      '../src/modules/billing/usage.persistence.js'
    );
    const shopId = randomUUID();
    const userId = randomUUID();
    try {
      await sql`insert into shops (country_code, id, name, slug, timezone) values ('ES', ${shopId}, ${plan}, ${shopId}, 'UTC')`;
      await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
      if (plan !== 'free') {
        await sql`insert into shop_billing (shop_id, plan, access_until)
          values (${shopId}, ${plan}, now() + interval '1 day')`;
      }
      await sql`insert into recipes (shop_id, name, status)
        select ${shopId}, 'Existing ' || i, 'verified' from generate_series(1, ${recipeLimit - 1}::int) i`;
      const period = await receiptPeriod(db, shopId, new Date());
      await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
        values (${shopId}, ${period.startsAt}, ${period.endsAt}, ${period.timezone})`;
      await sql`insert into document_usage (shop_id, kind, document_id, period_start, committed_at)
        select ${shopId}, 'receipt', gen_random_uuid(), ${period.startsAt}, now()
        from generate_series(1, ${receiptLimit - 1}::int)`;

      const signed: string[] = [];
      const jobs: MediaJobData[] = [];
      const deps = {
        ...mediaUploadServices,
        db,
        createPresignedUploadUrl: (path: string) => {
          signed.push(path);
          return Promise.resolve(path);
        },
        enqueueMediaJob: (data: MediaJobData) => {
          jobs.push(data);
          return Promise.resolve({ queued: true, jobId: 'unexpected' });
        },
      };
      const presign = (
        kind: 'receipt' | 'recipe',
        clientRequestId = randomUUID(),
      ) =>
        presignDocument(deps, {
          body: {
            kind,
            clientRequestId,
            sources: [{ contentType: 'image/jpeg', byteSize: 2 }],
          },
          shopId,
          userId,
          currency: 'USD',
          role: 'owner',
        });
      const recipeResults = await Promise.allSettled([
        new RecipePersistence().createRecipe(
          shopId,
          recipeSchema.parse({
            name: 'Manual',
            ingredients: [
              {
                extractedName: 'Flour',
                rawMaterialName: 'Flour',
                quantity: 1,
                rawSrcUnit: 'g',
              },
            ],
          }),
        ),
        presign('recipe'),
      ]);
      assert.equal(
        recipeResults.filter((result) => result.status === 'fulfilled').length,
        1,
      );
      const recipeError: unknown = recipeResults.find(
        (result) => result.status === 'rejected',
      )?.reason;
      assert.ok(recipeError instanceof AppError);
      assert.deepEqual(recipeError.details, {
        resource: 'recipes',
        limit: recipeLimit,
      });

      const receiptIds = [randomUUID(), randomUUID()];
      const receiptResults = await Promise.allSettled(
        receiptIds.map((id) => presign('receipt', id)),
      );
      assert.equal(
        receiptResults.filter((result) => result.status === 'fulfilled').length,
        1,
      );
      const rejectedIndex = receiptResults.findIndex(
        (result) => result.status === 'rejected',
      );
      const rejected = requireTestValue(receiptResults[rejectedIndex]);
      assert.equal(rejected.status, 'rejected');
      const receiptError: unknown = rejected.reason;
      assert.ok(receiptError instanceof AppError);
      assert.equal(receiptError.statusCode, 409);
      assert.equal(receiptError.code, 'QUOTA_EXCEEDED');
      assert.deepEqual(receiptError.details, {
        resource: 'receipts',
        limit: receiptLimit,
        resetsAt: new Date(period.endsAt).toISOString(),
      });
      const [rows] = await sql`select
        (select count(*)::int from receipts where shop_id = ${shopId}) as receipts,
        (select count(*)::int from media_uploads where id = ${requireTestValue(receiptIds[rejectedIndex])}) as rejected_uploads,
        (select count(*)::int from document_usage where document_id = ${requireTestValue(receiptIds[rejectedIndex])}) as rejected_holds`;
      assert.deepEqual(rows, {
        receipts: 1,
        rejected_uploads: 0,
        rejected_holds: 0,
      });
      assert.equal(
        signed.filter((path) => path.includes('/receipts/')).length,
        1,
      );
      assert.equal(jobs.length, 0);
      const usage = await readShopUsage(db, shopId, new Date());
      assert.equal(usage.plan, plan);
      assert.equal(usage.recipes.used + usage.recipes.reserved, recipeLimit);
      assert.deepEqual(usage.receipts, {
        limit: receiptLimit,
        used: receiptLimit - 1,
        reserved: 1,
        resetsAt: new Date(period.endsAt).toISOString(),
      });
    } finally {
      await sql.end();
    }
  });
}
