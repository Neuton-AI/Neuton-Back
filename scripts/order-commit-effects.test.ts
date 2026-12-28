import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  PostgresJsSession,
  PostgresJsTransaction,
} from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type * as schema from '../src/db/schema/index.js';
import { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import { SyncService } from '../src/modules/sync/sync.service.js';
import { actorFor } from './support/nestOrdersApp.js';
import { testDatabase } from './support/testDatabase.js';

for (const replay of [false, true]) {
  test(`rolled-back sync attempts discard their success effects, including replay=${String(replay)}`, async (t) => {
    let attempts = 0;
    const emitted: number[] = [];
    const persistence = new SyncPersistence(testDatabase({}));
    const client = postgres();
    t.after(() => client.end());
    const unavailable = (): never => {
      throw new Error('Unexpected database call in the commit-effects test');
    };
    const dialect = new PgDialect();
    const session = new PostgresJsSession<
      postgres.Sql & postgres.TransactionSql,
      typeof schema,
      ExtractTablesWithRelations<typeof schema>
    >(
      Object.assign(client, { savepoint: unavailable, prepare: unavailable }),
      dialect,
      undefined,
    );
    const transaction = new PostgresJsTransaction(dialect, session, undefined);
    persistence.mutate = async (_actor, _input, operation) => {
      attempts++;
      if (attempts === 1) {
        await operation(transaction);
        throw Object.assign(new Error('rollback'), { code: '40001' });
      }
      if (!replay) await operation(transaction);
      return { status: 201, body: { saved: true } };
    };
    const result = await new SyncService(persistence).mutate(
      actorFor(),
      {
        action: { permission: 'orders.create' },
        kind: 'order',
        documentId: null,
        method: 'POST',
        path: '/api/v1/orders',
        body: {},
        status: 201,
        mutationId: randomUUID(),
        version: 1,
        transactionIsolation: 'serializable',
      },
      (_tx, afterCommit) =>
        asyncTestResult(() => {
          const thisAttempt = attempts;
          afterCommit(() => {
            emitted.push(thisAttempt);
            return Promise.resolve();
          });
          return { saved: true };
        }),
    );
    assert.equal(attempts, 2);
    assert.deepEqual(result, { status: 201, body: { saved: true } });
    assert.deepEqual(emitted, replay ? [] : [2]);
  });
}

test('sync transactions retry only when their caller explicitly requests serializable isolation', async () => {
  let attempts = 0;
  const persistence = new SyncPersistence(testDatabase({}));
  persistence.mutate = () =>
    asyncTestResult(() => {
      attempts++;
      throw Object.assign(new Error('rollback'), { code: '40001' });
    });
  await assert.rejects(
    new SyncService(persistence).mutate(
      actorFor(),
      {
        action: { permission: 'orders.create' },
        kind: 'order',
        documentId: null,
        method: 'POST',
        path: '/api/v1/orders',
        body: {},
        status: 201,
        mutationId: randomUUID(),
        version: 1,
      },
      () => Promise.resolve({}),
    ),
  );
  assert.equal(attempts, 1);
});
