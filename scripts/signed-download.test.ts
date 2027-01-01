import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { mediaUploads, receipts, shops } from '../src/db/schema/index.js';
import { assertDocumentMagicBytes } from '../src/lib/documentSignatures.js';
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
    assert.equal(
      signed.searchParams.get('response-content-type'),
      'application/pdf',
    );
    assert.equal(signed.searchParams.get('response-content-disposition'), null);

    const attachment = await uploads.download(actor, path, 'attachment');
    const attachmentUrl = new URL(attachment.url);
    assert.equal(
      attachmentUrl.searchParams.get('response-content-type'),
      'application/pdf',
    );
    assert.equal(
      attachmentUrl.searchParams.get('response-content-disposition'),
      'attachment; filename="owned.pdf"',
    );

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

test('assertDocumentMagicBytes validates PDF, JPEG, PNG, WebP, and HEIC headers and rejects polyglots', () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const heic = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31,
  ]);
  const html = new TextEncoder().encode(
    '<html><script>alert(1)</script></html>',
  );

  assert.doesNotThrow(() => {
    assertDocumentMagicBytes(pdf, 'application/pdf');
  });
  assert.doesNotThrow(() => {
    assertDocumentMagicBytes(jpeg, 'image/jpeg');
  });
  assert.doesNotThrow(() => {
    assertDocumentMagicBytes(png, 'image/png');
  });
  assert.doesNotThrow(() => {
    assertDocumentMagicBytes(webp, 'image/webp');
  });
  assert.doesNotThrow(() => {
    assertDocumentMagicBytes(heic, 'image/heic');
  });

  for (const contentType of [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
  ]) {
    assert.throws(
      () => {
        assertDocumentMagicBytes(html, contentType);
      },
      { statusCode: 400 },
    );
  }
  assert.throws(
    () => {
      assertDocumentMagicBytes(png, 'image/jpeg');
    },
    { statusCode: 400 },
  );
});
