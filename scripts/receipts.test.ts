import type { AuditInput } from '../src/lib/audit.js';
import { apiLogger } from '../src/lib/logger/index.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { ReceiptsPersistence } from '../src/modules/receipts/receipts.persistence.js';
import { ReceiptsService } from '../src/modules/receipts/receipts.service.js';
import { TEST_SHOP } from './support/receiptsApp.js';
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

class StubReceiptsPersistence extends ReceiptsPersistence {
  override verify() {
    return Promise.resolve({
      receiptId: id,
      status: 'verified' as const,
      accepted: 3,
      rejected: 1,
      items: [],
    });
  }
}

test('ReceiptsService.verify records RECEIPT_VERIFIED with accepted and rejected counts', async () => {
  const audits: AuditInput[] = [];
  const persistence = new StubReceiptsPersistence();
  const service = new ReceiptsService(persistence, undefined, (input) => {
    audits.push(input);
    return Promise.resolve();
  });
  const actor: ActorContext = {
    shop: TEST_SHOP,
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      email: null,
      fullName: null,
      avatarUrl: null,
    },
    role: 'admin',
    requestId: 'req-1',
    traceId: 'trace-1',
    ipAddress: '127.0.0.1',
    log: apiLogger,
  };

  await service.verify(actor, id, { items: [{ id, accepted: true }] });

  assert.equal(audits.length, 1);
  const [firstAudit] = audits;
  assert.ok(firstAudit);
  assert.equal(firstAudit.eventType, 'RECEIPT_VERIFIED');
  assert.equal(firstAudit.resourceId, id);
  assert.deepEqual(firstAudit.metadata, { accepted: 3, rejected: 1 });
});
