import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { FakeDb } from './support/fakeDb.js';
import { buildNestPhase2App, SHOP_ID } from './support/nestPhase2App.js';
import { versionedMutationHeaders } from './support/versionedMutation.js';

const id = '55555555-5555-5555-5555-555555555555';
const path = `/api/v1/receipts/${id}`;
const headers = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };

test('receipt deletion is unregistered and leaves document and sync storage untouched', async () => {
  for (const role of ['member', 'admin', 'owner'] as const) {
    const db = new FakeDb({
      'select:receipts': [[{ id, status: 'unverified' }]],
    });
    const h = await buildNestPhase2App(db, role);
    try {
      await request(h.app.getHttpServer())
        .delete(path)
        .set(headers)
        .expect(404);
      await request(h.app.getHttpServer())
        .delete(path)
        .set(headers)
        .set(versionedMutationHeaders())
        .expect(404);
      assert.deepEqual(db.calls, []);
    } finally {
      await h.close();
    }
  }
});

test('Member can read receipt status and queue count but cannot correct or verify a receipt', async () => {
  const db = new FakeDb({
    'select:receipts': [[{ status: 'unverified' }], [{ count: 2 }]],
  });
  const h = await buildNestPhase2App(db, 'member');
  try {
    const api = request(h.app.getHttpServer());
    await api
      .get(`${path}/status`)
      .set(headers)
      .expect(200)
      .expect(({ body }) => {
        assert.equal(readTestResponseField(body, 'status'), 'unverified');
      });
    await api
      .get('/api/v1/receipts/queue/pending-count')
      .set(headers)
      .expect(200, { pending: 2 });
    await api
      .patch(path)
      .set(headers)
      .set(versionedMutationHeaders())
      .send({ merchantName: 'Late edit' })
      .expect(403);
    await api
      .post(`${path}/verify`)
      .set(headers)
      .set(versionedMutationHeaders())
      .send({ items: [{ id, accepted: true }] })
      .expect(403);
    assert.deepEqual(db.callSequence(), ['select:receipts', 'select:receipts']);
  } finally {
    await h.close();
  }
});
