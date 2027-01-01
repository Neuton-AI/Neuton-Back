import './support/testEnv.js';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import test from 'node:test';
import request from 'supertest';
import { z } from 'zod';
import { db } from '../src/db/client.js';
import { UploadsPersistence } from '../src/modules/uploads/uploads.persistence.js';
import { buildNestPhase2App, SHOP_ID } from './support/nestPhase2App.js';
import { readTestResponseField } from './support/testResponse.js';

function safeDiagnosticId(response: request.Response, code: string) {
  assert.equal(response.headers['x-trace-id'], undefined);
  assert.equal(
    readTestResponseField(response.body, 'error', 'traceId'),
    undefined,
  );
  assert.equal(readTestResponseField(response.body, 'error', 'code'), code);
  return z
    .uuid()
    .parse(readTestResponseField(response.body, 'error', 'diagnosticId'));
}

test('signed downloads preserve the URL, expiry and validation envelope', async (t) => {
  const url = 'https://storage.test/download';
  let downloadResult = () => Promise.resolve(url);
  const download = t.mock.method(UploadsPersistence.prototype, 'download', () =>
    downloadResult(),
  );
  const { app, close } = await buildNestPhase2App(db);
  try {
    const server: unknown = app.getHttpServer();
    assert.ok(server instanceof Server);
    const post = (body: object) =>
      request(server)
        .post('/api/v1/uploads/download-url')
        .set('cookie', '__Host-neuton-session=test')
        .set('x-shop-id', SHOP_ID)
        .set('x-trace-id', 'download-contract')
        .send(body);

    const invalid = await post({ path: 42 }).expect(400);
    const errorBody: unknown = invalid.body;
    const invalidId = safeDiagnosticId(invalid, 'VALIDATION_ERROR');
    assert.deepEqual(errorBody, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request',
        diagnosticId: invalidId,
        details: [
          {
            code: 'invalid_type',
            expected: 'string',
            received: 'number',
            path: ['path'],
            message: 'Expected string, received number',
          },
        ],
      },
    });

    const missing = await post({}).expect(400);
    const missingBody: unknown = missing.body;
    const missingId = safeDiagnosticId(missing, 'VALIDATION_ERROR');
    assert.deepEqual(missingBody, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request',
        diagnosticId: missingId,
        details: [
          {
            code: 'invalid_type',
            expected: 'string',
            received: 'undefined',
            path: ['path'],
            message: 'Required',
          },
        ],
      },
    });
    assert.notEqual(invalidId, missingId);
    assert.equal(download.mock.callCount(), 0);

    const path = `${SHOP_ID}/receipts/a.jpg`;
    const signed = await post({ path: `  ${path}  ` }).expect(200);
    const successBody: unknown = signed.body;
    assert.equal(signed.headers['x-trace-id'], undefined);
    assert.deepEqual(successBody, { url, expiresIn: 3600 });
    assert.equal(download.mock.callCount(), 1);
    const [firstDownload] = download.mock.calls;
    assert.ok(firstDownload);
    assert.equal(firstDownload.arguments[1], path);
    assert.equal(firstDownload.arguments[2], 'inline');

    await post({ path, disposition: 'attachment' }).expect(200);
    assert.equal(download.mock.callCount(), 2);
    const secondDownload = download.mock.calls[1];
    assert.ok(secondDownload);
    assert.equal(secondDownload.arguments[2], 'attachment');

    await post({ path, disposition: 'invalid' }).expect(400);
    assert.equal(download.mock.callCount(), 2);

    downloadResult = () => Promise.reject(new Error('private storage detail'));
    const failed = await post({ path }).expect(500);
    const failedId = safeDiagnosticId(failed, 'INTERNAL_ERROR');
    assert.deepEqual(failed.body, {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong',
        diagnosticId: failedId,
      },
    });
    assert.ok(!failed.text.includes('private storage detail'));
    assert.equal(download.mock.callCount(), 3);
  } finally {
    await close();
  }
});
