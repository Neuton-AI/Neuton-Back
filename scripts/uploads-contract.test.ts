import './support/testEnv.js';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import test from 'node:test';
import request from 'supertest';
import { db } from '../src/db/client.js';
import { UploadsPersistence } from '../src/modules/uploads/uploads.persistence.js';
import { buildNestPhase2App, SHOP_ID } from './support/nestPhase2App.js';

test('signed downloads preserve the URL, expiry and validation envelope', async (t) => {
  const url = 'https://storage.test/download';
  const download = t.mock.method(UploadsPersistence.prototype, 'download', () =>
    Promise.resolve(url),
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
    assert.equal(invalid.headers['x-trace-id'], 'download-contract');
    assert.deepEqual(errorBody, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request',
        details: [
          {
            code: 'invalid_type',
            expected: 'string',
            received: 'number',
            path: ['path'],
            message: 'Expected string, received number',
          },
        ],
        traceId: 'download-contract',
      },
    });

    const missing = await post({}).expect(400);
    const missingBody: unknown = missing.body;
    assert.deepEqual(missingBody, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request',
        details: [
          {
            code: 'invalid_type',
            expected: 'string',
            received: 'undefined',
            path: ['path'],
            message: 'Required',
          },
        ],
        traceId: 'download-contract',
      },
    });
    assert.equal(download.mock.callCount(), 0);

    const path = `${SHOP_ID}/receipts/a.jpg`;
    const signed = await post({ path: `  ${path}  ` }).expect(200);
    const successBody: unknown = signed.body;
    assert.deepEqual(successBody, { url, expiresIn: 3600 });
    assert.equal(download.mock.callCount(), 1);
    assert.equal(download.mock.calls[0]?.arguments[1], path);
  } finally {
    await close();
  }
});
