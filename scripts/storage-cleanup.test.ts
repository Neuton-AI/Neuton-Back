import assert from 'node:assert/strict';
import test from 'node:test';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { StorageCleanupDispatcher } from '../src/lib/storageCleanup.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { testDatabase } from './support/testDatabase.js';

test('cleanup dispatch logs the database error code from a wrapped failure', async () => {
  const cause = Object.assign(new Error('connection failed'), {
    code: 'ECONNREFUSED',
  });
  const db = testDatabase({
    execute() {
      return asyncTestResult(() => {
        throw new Error('query with sensitive parameters', { cause });
      });
    },
  });
  const events: Record<string, unknown>[] = [];
  const log = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        events.push(meta);
      },
    },
    {},
    'debug',
  );
  const dispatcher = new StorageCleanupDispatcher({
    db,
    log,
    deleteObject: () => Promise.resolve(undefined),
  });

  dispatcher.start();
  try {
    await assert.rejects(dispatcher.drain());
    assert.equal(events.length, 1);
    const [event] = events;
    assert.ok(event);
    assert.equal(event.event, 'storage_cleanup_dispatch_failed');
    assert.equal(event.errorType, 'Error');
    assert.equal(event.errorCode, 'ECONNREFUSED');
    assert.doesNotMatch(
      JSON.stringify(event),
      /sensitive parameters|connection failed/,
    );
  } finally {
    await dispatcher.stop();
  }
});

test('cleanup drain records separate deleted and expired counts without storage keys or fake traces', async () => {
  const events: Record<string, unknown>[] = [];
  const log = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        events.push(meta);
      },
    },
    {
      service: 'neuton-api',
      environment: 'test',
      version: 'dev',
      entryPoint: 'storage_cleanup',
    },
    'debug',
  );
  let call = 0;
  const shopId = '11111111-1111-1111-1111-111111111111';
  const rowId = '22222222-2222-4222-8222-222222222222';
  const storageKey = `${shopId}/recipes/secret-file.webp`;
  const db = testDatabase({
    execute() {
      call += 1;
      if (call === 1 || call === 3) {
        return asyncTestResult(() => [
          {
            id: rowId,
            storage_path: storageKey,
            shop_id: shopId,
            trace_id: 'recipe-photo-expiry',
            attempts: call === 1 ? 1 : 2,
          },
        ]);
      }
      return asyncTestResult(() => [{ id: rowId }]);
    },
  });

  let shouldFail = true;
  const dispatcher = new StorageCleanupDispatcher({
    db,
    log,
    beforeDrain: () => Promise.resolve(2),
    deleteObject: () => {
      if (shouldFail) {
        shouldFail = false;
        return Promise.reject(new Error('R2 temporary outage'));
      }
      return Promise.resolve();
    },
  });

  await dispatcher.drain();
  await dispatcher.drain();

  const summaries = events.filter(
    (event) => event.event === 'storage_cleanup_completed',
  );
  assert.equal(summaries.length, 2);
  const [first, second] = summaries;
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.outcome, 'degraded');
  assert.equal(first.expiredCount, 2);
  assert.equal(first.deletedCount, 0);
  assert.equal(first.failedCount, 1);
  assert.equal(first.stage, 'document.delete');
  assert.equal(first.trace_id, undefined);
  assert.equal(first.traceId, undefined);
  assert.equal(second.outcome, 'success');
  assert.equal(second.expiredCount, 2);
  assert.equal(second.deletedCount, 1);
  assert.equal(second.failedCount, 0);
  assert.equal(JSON.stringify(summaries).includes(storageKey), false);
  assert.equal(
    JSON.stringify(summaries).includes('recipe-photo-expiry'),
    false,
  );
});
