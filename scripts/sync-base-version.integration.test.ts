import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

test('base revisions prevent future client timestamps from overwriting intervening edits and preserve replay', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const [{ db, sql: connection }, { sql }, { buildSyncApplication }] =
    await Promise.all([
      import('../src/db/client.js'),
      import('drizzle-orm'),
      import('./support/syncApp.js'),
    ]);
  const shopId = randomUUID(),
    userId = randomUUID(),
    recipeId = randomUUID();
  const logs: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, record) => logs.push(record) },
    {},
    'info',
  );
  const fixture = await buildSyncApplication(
    db,
    {
      id: shopId,
      name: 'Base fixture',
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
  try {
    await db.execute(
      sql`insert into public.users(id,email, password_hash) VALUES (${userId}::uuid, 'base@example.test', 'unused-fixture-hash')`,
    );
    await db.execute(
      sql`insert into shops(country_code, id,name,slug) values ('ES', ${shopId}::uuid,'Base fixture',${shopId})`,
    );
    await db.execute(
      sql`insert into recipes(id,shop_id,name,status) values (${recipeId}::uuid,${shopId}::uuid,'Original','unverified')`,
    );
    const versions = await db.execute(
      sql`select updated_at from document_versions where shop_id=${shopId}::uuid and id=${recipeId}::uuid`,
    );
    const base = Number(requireTestValue(versions[0]).updated_at);
    const mutationId = randomUUID();
    const authHeaders = {
      cookie: '__Host-neuton-session=test-session',
      'x-shop-id': shopId,
      'x-sync-run-id': randomUUID(),
    };
    const mutationHeaders = {
      'x-sync-id': mutationId,
      'x-sync-version': String(base + 100),
      'x-sync-base-version': String(base),
    };
    for (const missing of Object.keys(mutationHeaders)) {
      const headers = {
        ...authHeaders,
        ...Object.fromEntries(
          Object.entries(mutationHeaders).filter(([name]) => name !== missing),
        ),
      };
      const rejected = await fixture.inject({
        method: 'PATCH',
        url: `/api/v1/recipes/${recipeId}`,
        headers,
        payload: { name: 'Rejected' },
      });
      assert.equal(rejected.statusCode, 400, `${missing}: ${rejected.body}`);
    }
    const [unchanged] =
      await db.execute(sql`select r.name, v.updated_at from recipes r
        join document_versions v on v.shop_id=r.shop_id and v.id=r.id and v.kind='recipe'
        where r.shop_id=${shopId}::uuid and r.id=${recipeId}::uuid`);
    const unchangedRow = requireTestValue(unchanged);
    assert.equal(unchangedRow.name, 'Original');
    assert.equal(Number(unchangedRow.updated_at), base);
    const patch = (
      name: string,
      version: number,
      expected: number,
      id = randomUUID(),
    ) =>
      fixture.inject({
        method: 'PATCH',
        url: `/api/v1/recipes/${recipeId}`,
        headers: {
          ...authHeaders,
          'x-sync-id': id,
          'x-sync-version': String(version),
          'x-sync-base-version': String(expected),
        },
        payload: { name },
      });
    const first = await patch('First edit', base + 100, base, mutationId);
    assert.equal(first.statusCode, 200);
    const snapshot = await fixture.inject({
      method: 'GET',
      url: `/api/v1/recipes/${recipeId}`,
      headers: {
        ...authHeaders,
        'x-sync-snapshot': 'true',
      },
    });
    assert.equal(snapshot.statusCode, 200);
    assert.equal(
      readTestResponseField(snapshot.json(), 'syncVersion'),
      base + 100,
    );
    assert.equal(
      readTestResponseField(snapshot.json(), 'recipe', 'name'),
      'First edit',
    );
    const stale = await patch('Stale edit', base + 10000, base);
    assert.equal(readTestResponseField(stale.json(), 'syncConflict'), true);
    assert.equal(
      (
        await db.execute(
          sql`select name from recipes where id=${recipeId}::uuid`,
        )
      )[0]?.name,
      'First edit',
    );
    assert.deepEqual(
      (await patch('First edit', base + 100, base, mutationId)).json(),
      first.json(),
    );
    assert.equal(
      (await patch('First edit', base + 100, base + 1, mutationId)).statusCode,
      409,
    );
    const mutations = logs.filter(
      ({ operation }) => operation === 'sync.mutation',
    );
    const snapshotEvent = requireTestValue(
      logs.find(({ operation }) => operation === 'sync.snapshot'),
    );
    assert.equal(snapshotEvent.syncRunId, authHeaders['x-sync-run-id']);
    assert.equal(snapshotEvent.route, '/api/v1/recipes/:id');
    assert.deepEqual(
      mutations.map(({ syncOutcome, statusCode }) => [syncOutcome, statusCode]),
      [
        ['rejected', 400],
        ['rejected', 400],
        ['rejected', 400],
        ['applied', 200],
        ['conflict', 200],
        ['applied', 200],
        ['conflict', 409],
      ],
    );
    assert.ok(
      mutations.every(
        ({ route, syncRunId }) =>
          route === '/api/v1/recipes/:id' &&
          syncRunId === authHeaders['x-sync-run-id'],
      ),
    );
    assert.equal(mutations[0]?.mutationId, undefined);
    assert.equal(mutations[3]?.mutationId, mutationId);
    assert.equal(requireTestValue(mutations[3]).recipeId, recipeId);
    assert.equal(mutations[5]?.mutationId, mutationId);
    const logsWithoutStructuredRecipeId = logs.map((entry) =>
      Object.fromEntries(
        Object.entries(entry).filter(([key]) => key !== 'recipeId'),
      ),
    );
    assert.ok(
      !JSON.stringify(logsWithoutStructuredRecipeId).includes(recipeId),
    );
  } finally {
    await fixture.close();
    await db.execute(sql`delete from shops where id=${shopId}::uuid`);
    await db.execute(sql`delete from public.users where id=${userId}::uuid`);
    await connection.end({ timeout: 2 });
  }
});
