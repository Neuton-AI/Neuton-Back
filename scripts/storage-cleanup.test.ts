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
