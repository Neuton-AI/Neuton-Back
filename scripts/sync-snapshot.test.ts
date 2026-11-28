import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncService } from '../src/modules/sync/sync.service.js';
import type { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import type { DocumentMeta } from '../src/lib/documentSync.js';
const actor = { role: 'owner', shop: { id: 'fixture-shop' } } as ActorContext;
const service = (versions: number[]) => new SyncService({ version: async () => versions.shift() } as unknown as SyncPersistence);
test('a download racing a commit is retried and labelled with the stable server revision', async () => {
  let reads = 0;
  const result = await service([1, 2, 2, 2]).snapshot(actor, 'recipe', 'id', async () => ({ recipe: { name: `Read ${++reads}` } }));
  assert.deepEqual(result, { recipe: { name: 'Read 2' }, syncVersion: 2 });
});
test('a continuously changing document is retried later rather than persisted with a wrong version', async () => {
  await assert.rejects(() => service([1, 2, 3, 4, 5, 6]).snapshot(actor, 'recipe', 'id', async () => ({ recipe: {} })),
    { statusCode: 503, code: 'SYNC_SNAPSHOT_RETRY' });
});

test('sync check only returns known document IDs in the authorized shop', async () => {
  const known = { kind: 'recipe', id: 'known', updatedAt: 10, deleted: false } as const;
  const removed = { kind: 'receipt', id: 'removed', updatedAt: 11, deleted: true } as const;
  const sync = new SyncService({
    documents: async (shopId: string, kinds: DocumentMeta['kind'][]) => {
      assert.equal(shopId, actor.shop.id);
      assert.deepEqual(kinds, ['receipt', 'recipe', 'order']);
      return [known, removed];
    },
  } as unknown as SyncPersistence);
  const result = await sync.check(actor, [
    { ...known, updatedAt: 12 },
    { ...removed, updatedAt: 5, deleted: false },
    { kind: 'order', id: 'unrecognized', updatedAt: 10 },
  ]);
  assert.deepEqual(result, { toPull: [removed], toPush: [{ ...known, updatedAt: 12 }] });
});

test('a snapshot without a scoped version returns 404 before reading a document', async () => {
  await assert.rejects(service([]).snapshot(actor, 'recipe', 'out-of-scope', async () => {
    assert.fail('document reader must not be called');
  }), { statusCode: 404 });
});
