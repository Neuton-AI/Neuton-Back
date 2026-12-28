import { asyncTestResult } from './support/asyncTestResult.js';
import { requireTestValue } from './support/requireTestValue.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  createDocumentPreview,
  prepareSourcePreviews,
  previewStoragePath,
  sourceStoragePaths,
} from '../src/lib/documentPreviews.js';
import type { MediaJobData } from '../src/lib/queue.js';
import {
  captureGroupSources,
  processGroup,
} from '../src/modules/processing/processing.persistence.js';
import {
  defaultWorkerDeps,
  type WorkerDeps,
} from '../src/modules/processing/processing.service.js';
import { FakeDb } from './support/fakeDb.js';
import { testDatabase } from './support/testDatabase.js';

const source = {
  sourceId: 'source-1',
  storagePath: 'shop/receipts/scan.png',
  contentType: 'image/png',
  originalFilename: 'scan.png',
  byteSize: 1,
};
const data: MediaJobData = {
  uploadId: 'upload',
  shopId: 'shop',
  uploadedBy: null,
  kind: 'receipt',
  quotaLeaseToken: '11111111-1111-4111-8111-111111111111',
};
const current = { ...data, documentId: 'receipt', sources: [source] };

function processingDb() {
  const row = {
    id: data.uploadId,
    shopId: data.shopId,
    kind: data.kind,
    receiptId: 'receipt',
    queuedAt: new Date(),
    processedAt: null,
    sources: [source],
  };
  const db = new FakeDb({
    'select:mediaUploads': [[row], [row]],
    'select:receipts': [[{ id: 'receipt' }]],
    'select:documentUsage': [
      [{ leaseToken: data.quotaLeaseToken, leaseUntil: new Date() }],
    ],
    'update:documentUsage': [[{ id: data.uploadId }]],
  });
  return { db, row };
}

test('image previews are bounded WebP, preserve aspect ratio, and save bytes', async () => {
  const input = await sharp({
    create: { width: 2400, height: 3600, channels: 3, background: '#ffffff' },
  })
    .png()
    .toBuffer();
  const result = await createDocumentPreview(input, 'image/png');
  const metadata = await sharp(result.bytes).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.width, 800);
  assert.equal(metadata.height, 1200);
  assert.ok(result.bytes.length < input.length);
});

test('small images are not enlarged and unsupported bytes fail safely', async () => {
  const input = await sharp({
    create: { width: 100, height: 200, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  const result = await createDocumentPreview(input, 'image/png');
  assert.equal(result.width, 100);
  assert.equal(result.height, 200);
  await assert.rejects(
    createDocumentPreview(Buffer.from('invalid'), 'image/heic'),
  );
});

test('source previews retain order, reuse metadata, and isolate a failed source', async () => {
  const existing = {
    storagePath: 'shop/existing.webp',
    contentType: 'image/webp' as const,
    width: 10,
    height: 20,
  };
  const sources = [
    source,
    { ...source, sourceId: 'source-2', preview: existing },
    { ...source, sourceId: 'source-3' },
  ];
  const failed: string[] = [];
  const result = await prepareSourcePreviews(
    sources,
    (current) =>
      asyncTestResult(() => {
        if (current.sourceId === 'source-3') throw new Error('decoder failed');
        return {
          ...existing,
          storagePath: previewStoragePath(current.storagePath),
        };
      }),
    (current) => {
      failed.push(current.sourceId);
    },
  );
  assert.deepEqual(
    result.map((current) => current.sourceId),
    sources.map((current) => current.sourceId),
  );
  assert.equal(
    result[0]?.preview?.storagePath,
    'shop/receipts/scan.png.preview-v1.webp',
  );
  assert.deepEqual(result[1]?.preview, existing);
  assert.equal(result[2]?.preview, undefined);
  assert.deepEqual(failed, ['source-3']);
});

test('cleanup includes deterministic preview keys even after metadata rollback', () => {
  assert.deepEqual(sourceStoragePaths(source), [
    source.storagePath,
    previewStoragePath(source.storagePath),
  ]);
});

test('group processing reuses original bytes, persists preview metadata, and redelivery skips generation', async () => {
  const { db, row } = processingDb();
  let reads = 0;
  const preview = {
    storagePath: previewStoragePath(source.storagePath),
    contentType: 'image/webp' as const,
    width: 100,
    height: 200,
  };
  const deps: WorkerDeps = {
    ...defaultWorkerDeps,
    db: testDatabase(db),
    getObjectBytes: () => {
      reads++;
      return Promise.resolve(new Uint8Array([1]));
    },
    createSourcePreview: (_source: unknown, bytes: Uint8Array) => {
      assert.deepEqual([...bytes], [1]);
      return Promise.resolve(preview);
    },
  };
  const captured = captureGroupSources(deps, current);
  await captured.getObjectBytes(source.storagePath);
  const prepared = { current, sources: await captured.previews() };
  await processGroup(deps, data, () => Promise.resolve(undefined), prepared);
  assert.equal(reads, 1);
  const saved = requireTestValue(db.onlyCallTo('update', 'mediaUploads').set);
  assert.deepEqual(saved.sources, [{ ...source, preview }]);
  assert.ok(saved.processedAt instanceof Date);
  db.push('select', 'mediaUploads', [{ ...row, processedAt: new Date() }]);
  await processGroup(
    deps,
    data,
    () =>
      asyncTestResult(() => {
        throw new Error('Must skip processed upload');
      }),
    prepared,
  );
  assert.equal(reads, 1);
});

test('group commits extraction when preview generation fails', async () => {
  const { db } = processingDb();
  const deps: WorkerDeps = {
    ...defaultWorkerDeps,
    db: testDatabase(db),
    getObjectBytes: () => Promise.resolve(new Uint8Array([1])),
    createSourcePreview: () =>
      Promise.reject(new Error('renderer unavailable')),
  };
  const captured = captureGroupSources(deps, current);
  await captured.getObjectBytes(source.storagePath);
  await processGroup(deps, data, () => Promise.resolve(undefined), {
    current,
    sources: await captured.previews(),
  });
  const saved = requireTestValue(db.onlyCallTo('update', 'mediaUploads').set);
  assert.deepEqual(saved.sources, [source]);
  assert.ok(saved.processedAt instanceof Date);
});
