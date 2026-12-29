# Postgres.js execution proof

Issue #322 · Wave W02 · T02

The Neuton API and worker each use the Postgres.js pool configured in `src/db/client.ts`. Instrument the first execution of each application `Query` and its settlement. The compiled proof matched **9 driver spans to 9 PostgreSQL operations**, including the driver's own `BEGIN` and `ROLLBACK`. Pool acquisition wait and queue depth are **not observable** through the supported Postgres.js interface.

## Driver paths and hook trade-offs

- [Database client](../../src/db/client.ts) passes one `postgres@3.4.9` client with `max: 10` and `prepare: false` to `drizzle-orm@0.45.4`. Drizzle's `postgres-js/driver.js` passes it to `PostgresJsSession`. The session uses `client.unsafe(query, params)`, with `.values()` for mapped rows, and creates a new session with the scoped client supplied by `client.begin` or `savepoint`.
- [Sync listener](../../src/modules/sync/postgres-sync-events.ts) uses `pg@8.23.1`, a dedicated `Client` named `neuton-sync-listener`. On each successful connection it sends three `LISTEN` commands for document, invitation, and membership changes. Notification delivery and connection loss/recovery belong to the listener lifecycle. The listener has no `pg.Pool`. Its commands and notifications are outside the Postgres.js counts. The separate direct Postgres.js client is used by the migration CLI, outside the API/worker proof.
- The ESM import of `postgres@3.4.9` resolves to `src/index.js` as declared in its `package.json`. `Sql(handler)` creates a lazy `Query` for a tagged template or `unsafe()`. `begin()` also calls `sql.unsafe('begin ' + …).execute()` on the original client, then its private `scope()` uses its own tagged client for savepoints, rollback and commit. Each reaches `Query.handle()` in `src/query.js`. Its `executed` flag flips before handing the query to the pool or transaction handler. For ordinary statements, `ReadyForQuery` in `src/connection.js` resolves the `Query` with a `Result` or sends the PostgreSQL error through `queryError` to `reject`. `CommandComplete` sets `Result.command` and, when the server supplies it, `Result.count`.

| Candidate | Coverage and safety |
| --- | --- |
| [`@opentelemetry/instrumentation-pg`](https://www.npmjs.com/package/@opentelemetry/instrumentation-pg) | Hooks `pg` client queries and `pg-pool`. The Postgres.js ESM package uses its own `Sql` and `Query` internally. In this application the automatic hook could reach the listener's `LISTEN` calls. |
| Postgres.js `debug` | `src/connection.js` calls `options.debug(id, string, parameters, types)` in `build(q)` before the write. It exposes the SQL and bind values, provides no result, error or settlement callback, and can run again on an internal prepared-statement retry. A truthy `debug` also makes `query`, `parameters`, `args`, `types` and `stack` enumerable on driver errors. Keep it disabled. |
| Postgres.js `connection`, `onclose`, `onparameter` | `connection` supplies startup parameters such as `application_name`. The callbacks report connection closure and server parameter changes. None exposes per-query execution or settlement. |
| Drizzle `logger` and built-in tracing | `logQuery(query, params)` runs before the driver's execution and can run before a cache hit. It receives SQL and binds, misses direct driver operations and misses the driver's private transaction commands. Tracing in this installed build is inert because `otel` is unset in `tracing.js`. The `postgres-js/session.js` tracing code includes `drizzle.query.text` and `drizzle.query.params` when a span is available, so enabling that path would require separate privacy and duplication controls. |
| Proxy or public execution wrapper | Wrapping the callable client, `unsafe` and transaction callbacks can cover caller-issued statements. The lexical `sql` objects inside `begin` and `scope` issue transaction control commands outside that wrapper. Starting at object creation also counts unused lazy queries. Returning a generic Promise would break Drizzle's `.values()` and other query modifiers. |
| Version-pinned `Query.handle` and per-instance `resolve` / `reject` | One dispatch-and-settlement boundary for the raw and Drizzle paths, including implicit transaction commands. It preserves the original lazy `Query`, driver callbacks and rejection. It is a private driver seam, so gate it on the installed driver shape and rerun compiled coverage tests when upgrading. |

## Pool observability

Postgres.js `src/index.js` keeps the pending `queries` queue and the `connecting`, `reserved`, `closed`, `ended`, `open`, `busy` and `full` connection queues in the factory closure. `handler` selects an open or closed connection, pipelines onto a busy one, or enqueues the query. `onopen` drains pending work. Transactions also have a private queue. The exported `sql` API and `types/index.d.ts` expose no queue gauge or checkout timestamp. The internal `onexecute` used for `BEGIN` in `src/connection.js` runs after the write is queued and is no general-purpose acquisition notification.

The tested clock runs from first `handle` to settlement and can include pool queueing, opening a connection, pipelining, server work and the response. A `debug` timestamp is at query build and cannot isolate pool acquisition from the other pre-build phases. Timing an explicit `reserve()` measures the calling operation's time to obtain that reservation, including connection setup when needed. Ordinary application queries use the pool directly, and routing them through `reserve()` would change their behavior. Omit checkout wait, queue depth and server-only statement time. Name the measured value client-side query duration.

## Handoff

- **T07** — Initialize the SDK before the compiled API and worker imports. Leave automatic `pg` and Drizzle database tracing out of the selected instrumentation list. Keep Postgres.js `debug` off. Prove a single instrumented startup for each process.
- **T22** — Install one guarded adapter on the pinned ESM `Query` prototype, sourced from an inert query created by the application client. At the first `handle`, capture the active service context and a monotonic start time. Wrap that instance's `resolve` and `reject`, call the originals with their receiver and values, and finish telemetry once. Scope it to the API/worker application operations. In `3.4.9` the `Sql` handlers have an own `debug` property even while debug is off, which distinguishes them from internal startup/type lookup handlers. Keep telemetry faults out of the driver's control flow. Write durations and failures independently of span sampling. Use fixed span names, bounded statement and operation values, explicitly vetted table names when available, vetted SQLSTATE on a genuine driver error, and command-tag affected rows when reliable. A zero-row write is valid evidence. Export fresh allowlisted records without SQL, templates, parameters, raw exceptions, free-text status descriptions, result rows, connection objects or notification payloads. Capture actual serialized OTLP bytes and check names, attributes, status and events with canaries.
- **T22 listener** — Add explicit connection/subscription and loss/recovery telemetry in the `PostgresSyncEvents` lifecycle. Use bounded names and outcomes for listener events. Keep them out of Postgres.js operation counts.
- **T23** — Wrap the existing business transaction boundary and correlate the driver settlement evidence with its attempt. Confirm commit on an acknowledged `COMMIT` command tag and rollback on an acknowledged top-level `ROLLBACK`. A rollback to a savepoint is local to that savepoint. A successful write or a rejected transaction promise alone gives insufficient settlement evidence. Treat missing acknowledgement as unknown and verify by read-back before claiming durability. Preserve the original transaction, retry and error behavior.

## Compiled ESM verification

Bases verified before editing were Back `77fce2bffd8379f4fd31a34598b9927d902369d9` and Front `5ed1ec82f4a39dbe198cc6b732800fdba91eb4cb`. The proof used Node `v24.14.0`, npm `11.9.0` and PostgreSQL `18.3` with the installed versions above. [T01 baseline](baseline.md)

From `Neuton-Back`, save the fixture below as `driver-proof.ts` in the indicated temporary directory. The existing runner allocates a random loopback port, creates its own disposable database with the standard schema, and removes it on exit. The fixture imports the compiled `dist/db/client.js` and uses the shared Drizzle and Postgres.js exports. It enables statement logging for the disposable session only and compares the trace capture with the server's log after setup, filtered to that backend PID.

```powershell
npm run test:postgres -- scripts/billing-worker-settlement.integration.test.ts
npm run build
$proof = 'Temp/t3/w02-t02-prove-postgres-js-coverage-2/utils'
node ./node_modules/typescript-7/bin/tsc -p "$proof/tsconfig.proof.json"
npm run test:postgres -- "$proof/dist/driver-proof.js"
```

The settlement test passed (1 test, 0 failures and 0 skips). The build ran `node ./node_modules/typescript-7/bin/tsc -p tsconfig.build.json` and exited 0. Fixture compilation and execution exited 0 (1 test, 0 failures and 0 skips). The fixture printed the following.

```text
server=SELECT,INSERT,UPDATE,BEGIN,INSERT,SELECT,ROLLBACK,SELECT,SELECT
spans=9/9 (7 ok, 2 error), missing=0 duplicate=0
rollback=confirmed rowIds=[1] sqlstate=22012,22012 rowsAffected=1,0,1
serialized UTF-8=949 bytes; canary hits=0/6
```

| Server operations | Span evidence |
| --- | --- |
| 1–3 · standalone `SELECT`, `INSERT`, zero-row `UPDATE` | Three successful spans. Affected rows were 1 and 0 for the writes. |
| 4–7 · `BEGIN`, `INSERT`, failing `SELECT`, `ROLLBACK` | Four spans. The insert affected 1 row before the failure, and the driver's own rollback settled successfully. |
| 8 · read back through the tagged client | One successful span although the same lazy query was consumed twice. Only the standalone insert survived. |
| 9 · standalone failing `SELECT` | One error span with `22012`. |

The fixture checks the full exported record shape and byte-scans the final UTF-8 span payload for the raw SQL canary, a tagged SQL canary, the full parameterized SQL template, the placeholder `$1`, a bind value and the server's exception message. Positive controls check marker detection and their presence in the disposable PostgreSQL log. No query is generated for an unused lazy query object.

The proof used an in-memory span sink with JSON serialization. Actual OTel SDK startup, parent propagation, and OTLP serialization are T07/T22 checks. The server census covers top-level application statements on a warm connection, including driver-generated transaction commands. Connection setup, driver housekeeping, multi-statement strings, streaming/cursors, transport failure and ambiguous commit acknowledgement were outside the runtime fixture. Treat a driver call with no server execution as a failed or cancelled client operation if observable, never as a confirmed server statement. Production coverage should preserve the pinned driver's modifiers and shutdown behavior.

<details>
<summary>Reproduce the temporary fixture</summary>

Save as `tsconfig.proof.json` beside `driver-proof.ts`.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "./dist",
    "rootDir": ".",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "sourceMap": true,
    "types": ["node"]
  },
  "include": ["./driver-proof.ts"]
}
```

Save as `driver-proof.ts`.

```ts
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sql as expression } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

type DriverQuery = {
  handle(): Promise<void>;
  executed: boolean;
  handler: object;
  strings: readonly string[];
  resolve(result: { command?: string; count?: number }): void;
  reject(error: unknown): void;
};

const url = process.env.DATABASE_URL ?? '';
assert.ok(/^postgresql:\/\/neuton_test_runner:[0-9a-f]{48}@127\.0\.0\.1:[1-9]\d{0,4}\/neuton_disposable$/.test(url), 'Expected the disposable PostgreSQL runner');
assert.equal(process.env.NEUTON_SKIP_ENV_FILES, '1');
const { db, sql }: { db: PostgresJsDatabase; sql: postgres.Sql } =
  await import(new URL('../../../../../dist/db/client.js', import.meta.url).href);

const statements = /^(select|insert|update|begin|rollback)\b/i;
const prototype = Object.getPrototypeOf(sql.unsafe('')) as DriverQuery;
const originalHandle = prototype.handle;
const capture = new AsyncLocalStorage<boolean>();
const spans: object[] = [];
const rawCanary = 't02_raw_sql_canary';
const taggedCanary = 't02_tagged_sql_canary';
const bindCanary = 't02_bind_canary';
const errorCanary = 't02_server_message_canary';
const fullTemplate = 'select /* t02_raw_sql_canary */ $1::text as value';
const failure = (bind: string) =>
  expression`select pg_temp.t02_fail(${bind}::text)`;
let rejected = 0;

function assertServerError(error: unknown): boolean {
  const cause = error instanceof sql.PostgresError ? error : (error as Error).cause;
  assert.ok(cause instanceof sql.PostgresError);
  assert.equal(cause.code, '22012');
  assert.equal(cause.message, errorCanary);
  rejected += 1;
  return true;
}

try {
  await sql`create temp table t02_proof (id int primary key, value text)`;
  await sql.unsafe("create function pg_temp.t02_fail(text) returns integer language plpgsql as $$ begin raise exception 't02_server_message_canary' using errcode = '22012'; end $$");
  await sql`set log_statement = 'all'`;
  const [location] = await sql<{data_directory: string}[]>`show data_directory`;
  assert.ok(location);
  assert.match(basename(dirname(location.data_directory)), /^neuton-postgres-/);
  const logPath = join(dirname(location.data_directory), 'postgres.log');
  const [backend] = await sql<{pid: number}[]>`select pg_backend_pid() as pid`;
  assert.ok(backend);
  const logOffset = (await readFile(logPath)).length;

  prototype.handle = function (this: DriverQuery) {
    if (!this.executed && capture.getStore() && Object.hasOwn(this.handler, 'debug')) {
      const match = statements.exec(this.strings[0]?.trimStart() ?? '');
      const operation = match?.[1]?.toUpperCase() ?? 'OTHER';
      const started = performance.now();
      const resolve = this.resolve;
      const reject = this.reject;
      let settled = false;
      const finish = (outcome: string, fields: object) => {
        if (settled) return;
        settled = true;
        spans.push({
          name: 'postgres.query',
          operation,
          outcome,
          durationMs: performance.now() - started,
          ...fields,
        });
      };
      this.resolve = (result) => {
        resolve.call(this, result);
        const write = operation === 'INSERT' || operation === 'UPDATE';
        const count = result.count;
        const rows = write && result.command === operation &&
          typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
        finish('ok', rows ? { rowsAffected: count } : {});
      };
      this.reject = (error) => {
        reject.call(this, error);
        const vetted = error instanceof sql.PostgresError && error.code === '22012';
        finish('error', vetted ? { sqlState: error.code } : {});
      };
    }
    return originalHandle.call(this);
  };

  await capture.run(true, async () => {
    void sql`select 't02_unexecuted_canary'`;
    const read = await db.execute<{value: string}>(
      expression`select /* t02_raw_sql_canary */ ${bindCanary}::text as value`);
    assert.equal(read[0]?.value, bindCanary);
    await db.execute(expression`insert into t02_proof values (1, ${bindCanary})`);
    await db.execute(expression`update t02_proof set value = ${bindCanary} where id = 99`);
    await assert.rejects(
      db.transaction(async (tx) => {
        const write = await tx.execute(expression`insert into t02_proof values (2, ${bindCanary})`);
        assert.equal(write.count, 1);
        await tx.execute(failure(bindCanary));
      }),
      assertServerError,
    );
    const readBack = sql<{id: number}[]>`select /* t02_tagged_sql_canary */ id from t02_proof order by id`;
    for (const rows of await Promise.all([readBack.execute(), readBack])) {
      assert.deepEqual(rows.map(({ id }) => id), [1]);
    }
    await assert.rejects(db.execute(failure(bindCanary)), assertServerError);
  });
  assert.equal(rejected, 2);

  const expected = ['SELECT', 'INSERT', 'UPDATE', 'BEGIN', 'INSERT', 'SELECT', 'ROLLBACK', 'SELECT', 'SELECT'];
  const logTail = (await readFile(logPath)).subarray(logOffset).toString('utf8');
  const logPattern = new RegExp(String.raw`\[${backend.pid}\].*LOG:\s+(?:statement:|execute [^:]+:)\s+(\w+)`, 'gi');
  const serverCommands = [...logTail.matchAll(logPattern)].map((match) => match[1]?.toUpperCase());
  assert.deepEqual(serverCommands, expected);
  const expectedFields = [
    {}, { rowsAffected: 1 }, { rowsAffected: 0 }, {}, { rowsAffected: 1 },
    { sqlState: '22012' }, {}, {}, { sqlState: '22012' },
  ];
  const expectedSpans = expected.map((operation, index) => ({
    name: 'postgres.query', operation,
    outcome: index === 5 || index === 8 ? 'error' : 'ok', ...expectedFields[index],
  }));
  const bytes = Buffer.from(JSON.stringify({ spans }), 'utf8');
  const exported = JSON.parse(bytes.toString('utf8')) as {
    spans: ({ durationMs: number } & Record<string, unknown>)[];
  };
  assert.deepEqual(exported.spans.map(({ durationMs, ...span }) => {
    assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
    return span;
  }), expectedSpans);

  const canaries = [rawCanary, taggedCanary, fullTemplate, '$1', bindCanary, errorCanary];
  for (const marker of canaries) {
    const needle = Buffer.from(marker, 'utf8');
    assert.ok(Buffer.concat([bytes, needle]).includes(needle));
    assert.equal(bytes.includes(needle), false);
  }
  assert.ok(logTail.includes(fullTemplate) && logTail.includes(taggedCanary) &&
    logTail.includes(bindCanary) && logTail.includes(errorCanary));
  console.log('server=' + serverCommands.join(','));
  console.log('spans=' + spans.length + '/' + serverCommands.length + ' (7 ok, 2 error), missing=0 duplicate=0');
  console.log('rollback=confirmed rowIds=[1] sqlstate=22012,22012 rowsAffected=1,0,1');
  console.log('serialized UTF-8=' + bytes.length + ' bytes; canary hits=0/' + canaries.length);
} finally {
  prototype.handle = originalHandle;
  await sql.end({ timeout: 5 });
}
```

</details>
