import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';
import { trace } from '@opentelemetry/api';
import { eq, sql as expression } from 'drizzle-orm';
import { Client } from 'pg';
import postgres from 'postgres';
import {
  getTelemetryState,
  shutdownTelemetry,
} from '../../dist/telemetry/bootstrap.js';

const url = process.env.DATABASE_URL ?? '';
assert.match(
  url,
  /^postgresql:\/\/neuton_test_runner:[0-9a-f]{48}@127\.0\.0\.1:[1-9]\d{0,4}\/neuton_disposable$/,
);
assert.equal(process.env.NEUTON_SKIP_ENV_FILES, '1');
assert.deepEqual(getTelemetryState()?.enabledSignals.toSorted(), [
  'metrics',
  'traces',
]);

const { sql, db } = await import('../../dist/db/client.js');
const { users } = await import('../../dist/db/schema/index.js');
const { PostgresSyncEvents } = await import(
  '../../dist/modules/sync/postgres-sync-events.js'
);
const { SyncEvents } = await import('../../dist/modules/sync/sync-events.js');
const tracer = trace.getTracer('neuton.db-telemetry-fixture');
const bind = 't22_bind_canary@example.test';
const rolledBack = 't22_rollback_canary@example.test';
const privateFailure = expression`select t22_private_failure(${bind}::text)`;
const notification = '730b5d1e-52dd-4ce6-8229-45f8b7b7d1ab';

async function underRoot(name, sample, run) {
  const samplingClass = sample ? 'critical' : 'probe';
  return tracer.startActiveSpan(
    name,
    { attributes: { 'neuton.operation.class': samplingClass } },
    async (span) => {
      try {
        assert.equal(span.isRecording(), sample);
        return await run();
      } finally {
        span.end();
      }
    },
  );
}

function assertOriginalFailure(error) {
  const cause = error instanceof sql.PostgresError ? error : error.cause;
  assert.ok(cause instanceof sql.PostgresError);
  assert.equal(cause.code, '22012');
  assert.equal(cause.message, 't22_error_canary');
  return true;
}

const commands = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'BEGIN',
  'INSERT',
  'SELECT',
  'ROLLBACK',
  'SELECT',
  'SELECT',
];
const control = new Client({ connectionString: url });
const otherPool = postgres(url, { max: 1 });
const events = new SyncEvents();
const source = new PostgresSyncEvents(url, events);
const received = [];
const unsubscribe = events.subscribe(notification, (event) =>
  received.push(event),
);

function nextEvent(kind) {
  return new Promise((resolve) => {
    const stop = events.subscribe(notification, (event) => {
      if (event === kind) {
        stop();
        resolve();
      }
    });
  });
}

try {
  await control.connect();
  await control.query(`create function t22_private_failure(text) returns integer language plpgsql as $$
    begin raise exception 't22_error_canary' using errcode = '22012'; end $$`);
  await control.query('create table t22_private_table (id integer)');
  await sql`set log_statement = 'all'`;
  const [directory] = await sql`show data_directory`;
  assert.match(
    basename(dirname(directory.data_directory)),
    /^neuton-postgres-/,
  );
  const serverLog = join(dirname(directory.data_directory), 'postgres.log');
  const [backend] = await sql`select pg_backend_pid() as pid`;
  const offset = (await readFile(serverLog)).length;
  const lazy = sql`select email from users /* t22_tagged_canary */ where email in (${bind}, ${rolledBack})`;

  await underRoot('fixture.census', true, async () => {
    void sql`select 't22_unexecuted_canary'`;
    const read = await db.execute(
      expression`select /* t22_raw_canary */ ${bind}::text as value`,
    );
    assert.equal(read[0].value, bind);
    const result = await db.insert(users).values({ email: bind });
    assert.equal(result.count, 1);
    const absent = await db
      .update(users)
      .set({ email: rolledBack })
      .where(eq(users.email, rolledBack));
    assert.equal(absent.count, 0);
    await assert.rejects(
      db.transaction(async (tx) => {
        const write = await tx.insert(users).values({ email: rolledBack });
        assert.equal(write.count, 1);
        await tx.execute(privateFailure);
      }),
      assertOriginalFailure,
    );
    for (const result of await Promise.all([lazy.execute(), lazy])) {
      assert.deepEqual(
        result.map(({ email }) => email),
        [bind],
      );
    }
    await assert.rejects(db.execute(privateFailure), assertOriginalFailure);
  });

  const log = (await readFile(serverLog)).subarray(offset).toString('utf8');
  const pattern = new RegExp(
    String.raw`\[${backend.pid}\].*LOG:\s+(?:statement:|execute [^:]+:)\s+(\w+)`,
    'gi',
  );
  assert.deepEqual(
    [...log.matchAll(pattern)].map((match) => match[1].toUpperCase()),
    commands,
  );
  for (const marker of [
    't22_raw_canary',
    't22_tagged_canary',
    't22_bind_canary',
    't22_error_canary',
    '$1',
  ]) {
    assert.ok(
      log.includes(marker),
      'expected a positive control in the disposable server log',
    );
  }

  await underRoot('fixture.savepoint', true, () =>
    sql.begin(async (tx) => {
      await assert.rejects(
        tx.savepoint('t22_savepoint_canary', async (nested) => {
          await nested`select 1`;
          throw new Error('t22_client_error_canary');
        }),
        { message: 't22_client_error_canary' },
      );
    }),
  );

  await underRoot('fixture.cursor', true, async () => {
    const values = [];
    for await (const batch of sql`select generate_series(1, 3) as n`.cursor(
      1,
    )) {
      values.push(batch[0].n);
    }
    assert.deepEqual(values, [1, 2, 3]);
  });

  await Promise.all([
    underRoot('fixture.private-table', true, async () => {
      await setImmediate();
      await sql`select id from t22_private_table`;
      await otherPool`select 2`;
      await assert.rejects(
        sql`do $$ begin raise exception 't22_unknown_error_canary' using errcode = 'Z9Z99'; end $$`,
        { code: 'Z9Z99' },
      );
    }),
    underRoot('fixture.unsampled', false, async () => {
      await assert.rejects(db.execute(privateFailure), assertOriginalFailure);
    }),
  ]);

  const reserved = await Promise.all(
    Array.from({ length: 10 }, () => sql.reserve()),
  );
  try {
    let done = false;
    const queued = underRoot('fixture.queued', true, async () => {
      assert.deepEqual(Array.from(await sql`select 4 as n`.values()), [[4]]);
      done = true;
    });
    await setImmediate();
    assert.equal(done, false);
    reserved.pop().release();
    await queued;
  } finally {
    for (const client of reserved) client.release();
  }

  await underRoot('fixture.listener', true, () => source.ready());
  const initial = nextEvent('document-change');
  await control.query("select pg_notify('neuton_document_changes', $1)", [
    notification,
  ]);
  await initial;
  const lost = nextEvent('unavailable');
  const terminated = await control.query(
    "select pg_terminate_backend(pid) as killed from pg_stat_activity where application_name = 'neuton-sync-listener'",
  );
  assert.deepEqual(terminated.rows, [{ killed: true }]);
  await lost;
  await underRoot('fixture.listener-recovery', true, () => source.ready());
  const recovered = nextEvent('document-change');
  await control.query("select pg_notify('neuton_document_changes', $1)", [
    notification,
  ]);
  await recovered;
  assert.deepEqual(received, [
    'reconcile',
    'document-change',
    'unavailable',
    'reconcile',
    'document-change',
  ]);

  const failedSource = new PostgresSyncEvents(
    new URL('/t22_missing_database_canary', url).href,
    new SyncEvents(),
  );
  try {
    await underRoot('fixture.listener-failure', true, () =>
      assert.rejects(failedSource.ready(), { code: '3D000' }),
    );
  } finally {
    await failedSource.close();
  }
} finally {
  unsubscribe();
  await Promise.all([
    source.close(),
    control.end(),
    otherPool.end({ timeout: 2 }),
    sql.end({ timeout: 2 }),
  ]);
  await shutdownTelemetry();
}
