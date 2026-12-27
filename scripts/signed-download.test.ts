import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { mediaUploads, receipts, shops } from '../src/db/schema/index.js';
import { apiLogger } from '../src/lib/logger/index.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { UploadsPersistence } from '../src/modules/uploads/uploads.persistence.js';
import { UploadsService } from '../src/modules/uploads/uploads.service.js';
import { TEST_SHOP } from './support/receiptsApp.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

test('download signs an owned PDF without a preview and rejects unlisted or foreign paths', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const shopId = randomUUID();
  const path = `${shopId}/receipts/owned.pdf`;
  const userId = randomUUID();
  const actor: ActorContext = {
    user: { id: userId, email: null, fullName: null, avatarUrl: null },
    shop: { ...TEST_SHOP, id: shopId },
    role: 'owner',
    requestId: randomUUID(),
    traceId: randomUUID(),
    log: apiLogger,
  };
  const uploads = new UploadsService(new UploadsPersistence());

  await db.insert(shops).values({
    countryCode: 'ES',
    id: shopId,
    name: 'Signed download fixture',
    slug: shopId,
  });
  try {
    const [receipt] = await db
      .insert(receipts)
      .values({
        shopId,
        merchantName: 'Market',
        receiptDate: '2026-01-01',
        totalAmount: '1.00',
        currency: 'USD',
      })
      .returning({ id: receipts.id });
    assert.ok(receipt);
    await db.insert(mediaUploads).values({
      shopId,
      kind: 'receipt',
      receiptId: receipt.id,
      sources: [
        {
          sourceId: randomUUID(),
          storagePath: path,
          contentType: 'application/pdf',
          byteSize: 21,
          originalFilename: 'owned.pdf',
        },
      ],
    });

    const { url } = await uploads.download(actor, path);
    const signed = new URL(url);
    assert.equal(signed.protocol, 'https:');
    assert.ok(signed.pathname.endsWith(`/${path}`));
    assert.ok(signed.searchParams.has('X-Amz-Signature'));
    await assert.rejects(uploads.download(actor, `${path}.preview-v1.webp`), {
      statusCode: 404,
    });
    await assert.rejects(
      uploads.download(actor, `${randomUUID()}/receipts/foreign.pdf`),
      { statusCode: 403 },
    );
  } finally {
    await db.delete(shops).where(eq(shops.id, shopId));
  }
});
