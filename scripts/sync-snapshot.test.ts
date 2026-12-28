import { asyncTestResult } from './support/asyncTestResult.js';
import { actorFor } from './support/nestOrdersApp.js';
import { testDatabase } from './support/testDatabase.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import { SyncService } from '../src/modules/sync/sync.service.js';

const actor = actorFor();
function service(versions: number[]) {
  const persistence = new SyncPersistence(testDatabase({}));
  persistence.version = () => Promise.resolve(versions.shift());
  return new SyncService(persistence);
}
test('a download racing a commit is retried and labelled with the stable server revision', async () => {
  let reads = 0;
  const result = await service([1, 2, 2, 2]).snapshot(
    actor,
    'recipe',
    'id',
    () => asyncTestResult(() => ({ recipe: { name: `Read ${++reads}` } })),
  );
  assert.deepEqual(result, { recipe: { name: 'Read 2' }, syncVersion: 2 });
});
test('a continuously changing document is retried later rather than persisted with a wrong version', async () => {
  await assert.rejects(
    () =>
      service([1, 2, 3, 4, 5, 6]).snapshot(actor, 'recipe', 'id', () =>
        Promise.resolve({
          recipe: {},
        }),
      ),
    { statusCode: 503, code: 'SYNC_SNAPSHOT_RETRY' },
  );
});

test('a snapshot without a scoped version returns 404 before reading a document', async () => {
  await assert.rejects(
    service([]).snapshot(actor, 'recipe', 'out-of-scope', () =>
      asyncTestResult(() => {
        assert.fail('document reader must not be called');
      }),
    ),
    { statusCode: 404 },
  );
});
