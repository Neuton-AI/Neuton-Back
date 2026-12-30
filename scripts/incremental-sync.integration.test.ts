import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { PostgresSyncEvents } from '../src/modules/sync/postgres-sync-events.js';
import { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import {
  membershipEventScope,
  SyncEvents,
} from '../src/modules/sync/sync-events.js';
import { requireTestValue } from './support/requireTestValue.js';
import { buildSyncApplication } from './support/syncApp.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

test('sync pages across concurrent commits, sends tombstones, and resets on changed access', {
  skip: skipWithoutDisposableDatabase,
  timeout: 60_000,
}, async () => {
  const { db, sql: connection } = await import('../src/db/client.js');
  const sync = new SyncPersistence(db);
  const shopId = randomUUID();
  const foreignShop = randomUUID();
  const userId = randomUUID();
  const foreignId = randomUUID();
  const logs: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, record) => logs.push(record) },
    {},
    'info',
  );
  const app = await buildSyncApplication(
    db,
    {
      id: shopId,
      name: 'Incremental sync',
      slug: shopId,
      currency: 'USD',
      timezone: 'UTC',
      countryCode: 'ES',
      storeAddress: null,
      targetProfitMargin: '30',
      hourlyLaborCost: '25',
      deliveryBaseFee: '5',
    },
    userId,
    'owner',
    { logger },
  );
  const syncRunId = randomUUID();
  const readChanges = (payload: unknown, runId: string = syncRunId) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/sync/changes?cursor=synthetic-query-value',
      headers: {
        cookie: '__Host-neuton-session=test-session',
        'x-shop-id': shopId,
        'x-sync-run-id': runId,
      },
      payload,
    });
  const hints: string[] = [];
  const events = new SyncEvents();
  const source = new PostgresSyncEvents(
    requireTestValue(testDatabaseUrl),
    events,
  );
  const stop = events.subscribe(membershipEventScope(shopId, userId), (hint) =>
    hints.push(hint),
  );
  try {
    await source.ready();
    await db.execute(
      sql`insert into users(id,email,password_hash) values (${userId}::uuid,'incremental@example.test','fixture')`,
    );
    await db.execute(
      sql`insert into shops(country_code, id,name,slug) values ('ES', ${shopId}::uuid,'Shop',${shopId}),('ES', ${foreignShop}::uuid,'Other shop',${foreignShop})`,
    );
    await db.execute(
      sql`insert into shop_members(shop_id,user_id,role) values (${shopId}::uuid,${userId}::uuid,'owner')`,
    );
    await db.execute(sql`insert into document_versions(shop_id,kind,id,updated_at)
      select ${shopId}::uuid,'recipe',gen_random_uuid(),1 from generate_series(1,501)`);
    await db.execute(
      sql`insert into document_versions(shop_id,kind,id,updated_at) values (${foreignShop}::uuid,'recipe',${foreignId}::uuid,1)`,
    );

    const first = await sync.changes(shopId, userId, {});
    assert.equal(first.status, 'changes');
    assert.equal(first.documents.length, 500);
    assert.ok(first.page);
    assert.equal((await readChanges({})).statusCode, 200);
    const deletedId = requireTestValue(first.documents[0]).id;
    let release!: () => void;
    let staged!: () => void;
    const stagedWrite = new Promise<void>((resolve) => {
      staged = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = db.transaction(async (tx) => {
      await tx.execute(
        sql`update document_versions set deleted = true, updated_at = 2 where shop_id = ${shopId}::uuid and id = ${deletedId}::uuid`,
      );
      staged();
      await hold;
    });
    try {
      await Promise.race([stagedWrite, write]);
      const last = await sync.changes(shopId, userId, {
        page: first.page,
        accessKey: first.accessKey,
      });
      assert.equal(last.status, 'changes');
      assert.equal(last.cursor, first.cursor);
      assert.equal(last.documents.length, 1);
      assert.equal(last.page, null);
      assert.ok(
        ![deletedId, foreignId].includes(
          requireTestValue(last.documents[0]).id,
        ),
      );
    } finally {
      release();
      await write;
    }

    const changes = await sync.changes(shopId, userId, {
      cursor: first.cursor,
      accessKey: first.accessKey,
    });
    assert.equal(changes.status, 'changes');
    assert.deepEqual(changes.documents, [
      { kind: 'recipe', id: deletedId, updatedAt: 2, deleted: true },
    ]);
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute(
          sql`update document_versions set updated_at = 3 where id = ${deletedId}::uuid`,
        );
        throw new Error('rollback');
      }),
      /rollback/,
    );
    const cursor = { cursor: changes.cursor, accessKey: changes.accessKey };
    const response = await readChanges(cursor);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(readTestResponseField(response.json(), 'documents'), []);
    assert.equal(
      readTestResponseField(response.json(), 'cursor'),
      cursor.cursor,
    );
    await assert.rejects(sync.changes(foreignShop, userId, cursor), {
      statusCode: 403,
    });

    await db.execute(
      sql`update shop_members set role = 'member' where shop_id = ${shopId}::uuid and user_id = ${userId}::uuid`,
    );
    const deadline = Date.now() + 5_000;
    while (!hints.includes('access-change') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(hints.includes('access-change'));
    const reset = await sync.changes(shopId, userId, cursor);
    assert.equal(reset.status, 'reset');
    assert.notEqual(reset.accessKey, cursor.accessKey);
    const resetResponse = await readChanges(cursor, 'synthetic-malformed-run');
    assert.equal(resetResponse.statusCode, 200);
    assert.equal(
      readTestResponseField(resetResponse.json(), 'status'),
      'reset',
    );
    assert.equal(
      readTestResponseField(resetResponse.json(), 'resetReason'),
      undefined,
    );
    const syncLogs = logs.filter(
      ({ operation }) => operation === 'sync.changes',
    );
    assert.deepEqual(
      syncLogs.map(
        ({
          syncOutcome,
          outcome,
          reason,
          documentCount,
          pageCount,
          hasMore,
          syncRunId: runId,
          statusCode,
          route,
        }) => [
          syncOutcome,
          outcome,
          reason,
          documentCount,
          pageCount,
          hasMore,
          runId,
          statusCode,
          route,
        ],
      ),
      [
        [
          'changes',
          'success',
          'none',
          500,
          1,
          true,
          syncRunId,
          200,
          '/api/v1/sync/changes',
        ],
        [
          'unchanged',
          'success',
          'none',
          0,
          1,
          false,
          syncRunId,
          200,
          '/api/v1/sync/changes',
        ],
        [
          'reset',
          'reset',
          'access_scope_changed',
          0,
          0,
          false,
          undefined,
          200,
          '/api/v1/sync/changes',
        ],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(logs),
      /synthetic-query-value|synthetic-malformed-run|test-session/,
    );
    for (const value of [
      cursor.accessKey,
      reset.accessKey,
      deletedId,
      foreignId,
    ]) {
      assert.ok(!JSON.stringify(logs).includes(value));
    }
    await db.execute(
      sql`delete from shop_members where shop_id = ${shopId}::uuid and user_id = ${userId}::uuid`,
    );
    await assert.rejects(sync.changes(shopId, userId, cursor), {
      statusCode: 403,
    });
  } finally {
    stop();
    await source.close();
    await app.close();
    await db.execute(
      sql`delete from shops where id in (${shopId}::uuid,${foreignShop}::uuid)`,
    );
    await db.execute(sql`delete from users where id = ${userId}::uuid`);
    await connection.end({ timeout: 2 });
  }
});
