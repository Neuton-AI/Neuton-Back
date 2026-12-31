import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../src/lib/logger/events.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { decodeHeic } from '../src/lib/recipePhotoHeic.js';
import {
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
  deleteObject,
  getObjectBytes,
  getObjectMetadata,
  putPreviewBytes,
} from '../src/lib/storage.js';
import { resetDependencyMetricsForTest } from '../src/telemetry/dependency.js';

test('storage operations emit separate redacted telemetry and unsampled metrics without paths or signed URLs', async (t) => {
  const events: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];
  const capture = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        events.push(meta);
      },
    },
    {},
    'debug',
    'api',
  );
  const forwardEvent = capture.event.bind(capture);
  t.mock.method(
    LoggerImpl.prototype,
    'event',
    (payload: TelemetryEventInput, trusted?: TrustedContext) => {
      forwardEvent(payload, trusted);
    },
  );
  resetDependencyMetricsForTest({
    record(input) {
      metrics.push({ ...input });
    },
  });
  t.after(() => {
    resetDependencyMetricsForTest(undefined);
  });

  const secretKey = 'shop-secret-canary/receipts/private-filename-canary.pdf';
  const secretError = 'RAW_STORAGE_ERROR_CANARY_991';
  const payloadBytes = new Uint8Array([1, 2, 3, 4]);

  const sendMock = t.mock.method(
    S3Client.prototype,
    'send',
    (command: { constructor: { name: string } }) => {
      const name = command.constructor.name;
      if (name === 'PutObjectCommand' || name === 'DeleteObjectCommand') {
        return Promise.resolve({});
      }
      if (name === 'HeadObjectCommand') {
        return Promise.resolve({
          ContentLength: payloadBytes.byteLength,
          ContentType: 'application/pdf',
        });
      }
      if (name === 'GetObjectCommand') {
        return Promise.resolve({
          Body: {
            transformToByteArray: () => Promise.resolve(payloadBytes),
          },
        });
      }
      return Promise.resolve({});
    },
  );

  const uploadUrl = await createPresignedUploadUrl(
    secretKey,
    'application/pdf',
  );
  const downloadUrl = await createPresignedDownloadUrl(secretKey);
  assert.ok(uploadUrl.includes('X-Amz-Signature'));
  assert.ok(downloadUrl.includes('X-Amz-Signature'));

  await putPreviewBytes(secretKey, payloadBytes);
  const downloaded = await getObjectBytes(secretKey, 1024);
  assert.deepEqual(downloaded, payloadBytes);
  const meta = await getObjectMetadata(secretKey);
  assert.equal(meta.byteSize, 4);
  await deleteObject(secretKey);
  assert.equal(sendMock.mock.callCount(), 4);

  sendMock.mock.mockImplementationOnce(() =>
    Promise.reject(
      Object.assign(
        new Error(`NoSuchKey ${secretKey} ${downloadUrl} ${secretError}`),
        { name: 'NoSuchKey' },
      ),
    ),
  );
  await assert.rejects(getObjectBytes(secretKey, 1024), /NoSuchKey/);

  sendMock.mock.mockImplementationOnce(() =>
    Promise.resolve({
      Body: {
        transformToByteArray: () => Promise.resolve(new Uint8Array(64)),
      },
    }),
  );
  await assert.rejects(
    getObjectBytes(secretKey, 8),
    /exceeds upload byte limit/,
  );

  const invalidHeicCanary = Buffer.from(
    'PRIVATE_HEIC_BYTES_CANARY_441_NOT_A_VALID_HEIC',
  );
  await assert.rejects(decodeHeic(invalidHeicCanary, 40_000_000));

  assert.deepEqual(
    events.map(({ dependency, provider, operation, outcome, reason }) => ({
      dependency,
      provider,
      operation,
      outcome,
      reason,
    })),
    [
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.sign',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.sign',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.upload',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.download',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.inspect',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.delete',
        outcome: 'success',
        reason: 'none',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.download',
        outcome: 'failure',
        reason: 'resource_not_found',
      },
      {
        dependency: 'object_storage',
        provider: 'cloudflare_r2',
        operation: 'document.download',
        outcome: 'rejected',
        reason: 'invalid_input',
      },
      {
        dependency: 'document_conversion',
        provider: 'libheif',
        operation: 'document.convert',
        outcome: 'rejected',
        reason: 'invalid_document',
      },
    ],
  );

  assert.equal(metrics.length, 9);
  for (const metric of metrics) {
    assert.ok(Number.isFinite(metric.durationMs));
    assert.equal(typeof metric.durationMs, 'number');
  }

  const serialized = JSON.stringify({ events, metrics });
  for (const canary of [
    secretKey,
    'private-filename-canary',
    'X-Amz-Signature',
    uploadUrl,
    downloadUrl,
    secretError,
    'PRIVATE_HEIC_BYTES_CANARY_441',
  ]) {
    assert.ok(!serialized.includes(canary), `leaked ${canary}`);
  }
});
