import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { PostgresSyncEvents } from '../src/modules/sync/postgres-sync-events.js';
import {
  SyncEventSource,
  SyncEvents,
} from '../src/modules/sync/sync-events.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('native PostgreSQL notifications commit, roll back, fan out and recover without a provider', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const url = requireTestValue(testDatabaseUrl);
  const writer = new Client({ connectionString: url });
  // Use different settings to prove the Nest listener takes the direct URL.
  process.env.DATABASE_URL = 'postgresql://unused@127.0.0.1:1/unused';
  const { SyncModule } = await import('../src/modules/sync/sync.module.js');
  const app = await NestFactory.createApplicationContext(SyncModule, {
    logger: false,
    abortOnError: false,
  });
  const hubs = [app.get(SyncEvents), new SyncEvents()];
  const secondSource = new PostgresSyncEvents(url, requireTestValue(hubs[1]));
  const sources = [app.get(SyncEventSource), secondSource];
  const shop = randomUUID();
  const order = randomUUID();
  const received: string[][] = [[], []];
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Notification timed out');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    await writer.connect();
    await writer.query(
      "INSERT INTO shops (id, name, slug, country_code) VALUES ($1, 'Native sync', $2, 'ES')",
      [shop, shop],
    );
    hubs.forEach((hub, index) => {
      hub.subscribe(shop, (event) =>
        requireTestValue(received[index]).push(event),
      );
    });
    await Promise.all(sources.map((source) => source.ready()));
    received.forEach((events) => {
      events.length = 0;
    });
    await writer.query('BEGIN');
    await writer.query(
      'INSERT INTO orders (id, shop_id, order_number, profit_snapshot) VALUES ($1, $2, 1, 0)',
      [order, shop],
    );
    assert.equal(JSON.stringify(received), '[[],[]]');
    await writer.query('COMMIT');
    await waitFor(() =>
      received.every((events) => events.includes('document-change')),
    );
    const initial = await writer.query(
      'SELECT change_revision, deleted FROM document_versions WHERE shop_id = $1 AND id = $2',
      [shop, order],
    );
    assert.deepEqual(initial.rows, [{ change_revision: '1', deleted: false }]);
    const firstVersion = initial.rows[0];
    assert.ok(firstVersion);
    received.forEach((events) => {
      events.length = 0;
    });
    await writer.query('BEGIN');
    await writer.query(
      "UPDATE orders SET customer_name = 'Discarded' WHERE id = $1",
      [order],
    );
    await writer.query('ROLLBACK');
    const rolledBack = await writer.query(
      'SELECT change_revision, deleted FROM document_versions WHERE shop_id = $1 AND id = $2',
      [shop, order],
    );
    assert.deepEqual(rolledBack.rows, initial.rows);
    // The next committed change is a delivery barrier for the rolled-back write.
    await writer.query('DELETE FROM orders WHERE id = $1', [order]);
    await waitFor(() => received.every((events) => events.length === 1));
    assert.equal(
      JSON.stringify(received),
      '[["document-change"],["document-change"]]',
    );
    const deleted = await writer.query<{
      change_revision: string;
      deleted: boolean;
    }>(
      'SELECT change_revision, deleted FROM document_versions WHERE shop_id = $1 AND id = $2',
      [shop, order],
    );
    const tombstone = deleted.rows[0];
    assert.ok(tombstone);
    assert.equal(tombstone.deleted, true);
    assert.ok(
      BigInt(tombstone.change_revision) > BigInt(firstVersion.change_revision),
    );
    await writer.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='neuton-sync-listener' AND pid <> pg_backend_pid()",
    );
    await waitFor(() =>
      received.every((events) => events.includes('unavailable')),
    );
    await Promise.all(sources.map((source) => source.ready()));
    assert.ok(received.every((events) => events.includes('reconcile')));
  } finally {
    try {
      await Promise.all([app.close(), secondSource.close()]);
      await writer.query('ROLLBACK');
      await writer.query('DELETE FROM shops WHERE id = $1', [shop]);
    } finally {
      await writer.end();
    }
  }
});
