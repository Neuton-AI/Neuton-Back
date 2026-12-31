import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema/index.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import type { LogMeta } from '../src/lib/logger/types.js';
import {
  StorageCleanupDispatcher,
  scheduleObjectDeletions,
} from '../src/lib/storageCleanup.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const url = testDatabaseUrl;
test('durable cleanup rolls back with its transaction, leases competing workers, retries and recovers crashes', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const namespace = `cleanup_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(url), {
    max: 4,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  const shopId = randomUUID();
  const path = `${shopId}/recipe/page.jpg`;
  const events: LogMeta[] = [];
  const log = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        events.push(meta);
      },
    },
    {},
    'debug',
  );
  try {
    await connection.unsafe(`create schema ${namespace};
      create table ${namespace}.storage_object_deletions (like public.storage_object_deletions including all);`);
    const db = drizzle(connection, { schema });
    let now = Date.now() + 1000;
    const clock = () => new Date(now);
    const schedule = () =>
      scheduleObjectDeletions(db, {
        shopId,
        traceId: 'cleanup-test',
        paths: [path, path],
      });
    const count = async () =>
      requireTestValue(
        (
          await connection<
            { count: number }[]
          >`select count(*)::int as count from storage_object_deletions`
        )[0],
      ).count;
    const observer = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      deleteObject: () => {
        assert.fail('uncommitted intent must not be visible');
      },
    });
    await assert.rejects(
      db.transaction(async (tx) => {
        await scheduleObjectDeletions(tx, {
          shopId,
          traceId: 'rollback',
          paths: [path],
        });
        assert.equal(await observer.drain(), 0);
        throw new Error('outer rollback');
      }),
      /outer rollback/,
    );
    assert.equal(await count(), 0);

    await schedule();
    assert.equal(await count(), 1);

    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const first = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      deleteObject: async () => {
        calls++;
        started();
        await gate;
      },
    });
    const second = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      deleteObject: () => {
        calls++;
        return Promise.resolve();
      },
    });
    const draining = first.drain();
    await entered;
    assert.equal(await second.drain(), 0);
    release();
    await draining;
    assert.equal(calls, 1);
    assert.equal(await count(), 0);

    await schedule();
    assert.equal(await count(), 1, 'paths are deduplicated');
    const failing = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      deleteObject: () => Promise.reject(new Error('private storage details')),
    });
    await failing.drain();
    assert.equal(await count(), 1);
    assert.equal(await second.drain(), 0, 'retry waits for its due date');
    now += 5000;
    await second.drain();
    assert.equal(await count(), 0);

    await schedule();
    await connection`update storage_object_deletions set lease_token=${randomUUID()},lease_until=${new Date(now - 1).toISOString()}`;
    await second.drain();
    assert.equal(await count(), 0, 'expired leases recover after restart');

    await schedule();
    const crashed = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      deleteObject: async () => {
        // Simulate a successful R2 delete followed by loss of the lease before DB ack.
        await connection`update storage_object_deletions set lease_token=${randomUUID()},lease_until=${new Date(now - 1).toISOString()}`;
      },
    });
    await crashed.drain();
    assert.equal(
      await count(),
      1,
      'stale owner cannot acknowledge another lease',
    );
    await second.drain();
    assert.equal(
      await count(),
      0,
      'already-absent R2 object can be deleted again safely',
    );
    await schedule();
    const timeout = new StorageCleanupDispatcher({
      db,
      log,
      now: clock,
      timeoutMs: 10,
      deleteObject: async () => new Promise<void>(() => undefined),
    });
    await timeout.drain();
    assert.equal(await count(), 1, 'timeouts retain durable work');
    assert.equal(
      JSON.stringify(events).includes('private storage details'),
      false,
    );
    const retries = events.filter(
      (event) => event.event === 'storage_cleanup_retry',
    );
    assert.ok(retries.length > 0);
    for (const event of retries) {
      assert.equal(event.traceId, undefined);
      assert.equal(event.requestId, undefined);
      assert.equal(typeof event.attempt, 'number');
    }
  } finally {
    await connection.unsafe(`drop schema if exists ${namespace} cascade`);
    await connection.end({ timeout: 5 });
  }
});
