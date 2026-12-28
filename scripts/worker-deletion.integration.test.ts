import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Database } from '../src/db/client.js';
import * as schema from '../src/db/schema/index.js';
import type { MediaJobData } from '../src/lib/queue.js';
import { runJob } from '../src/worker.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Pause after the actual SELECT has acquired its row lock, not before executing it. */
function observe<T extends Database | Transaction>(
  database: T,
  table: unknown,
  onRows: () => Promise<void>,
): T {
  let observed = false;
  const query = (target: object, match = false): object =>
    new Proxy(target, {
      get(object, key) {
        if (key === 'then')
          return (
            resolve: (rows: unknown) => void,
            reject: (error: unknown) => void,
          ) =>
            Promise.resolve(object)
              .then(async (rows) => {
                if (match && !observed) {
                  observed = true;
                  await onRows();
                }
                return rows;
              })
              .then(resolve, reject);
        const value: unknown = Reflect.get(object, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, object, args);
          assert.ok(typeof result === 'object' && result !== null);
          return query(result, key === 'from' ? args[0] === table : match);
        };
      },
    });
  return new Proxy(database, {
    get(object, key) {
      if (key === 'transaction')
        return (run: (tx: Transaction) => Promise<unknown>) =>
          object.transaction((tx) => run(observe(tx, table, onRows)));
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, object, args);
        if (key !== 'select') return result;
        assert.ok(typeof result === 'object' && result !== null);
        return query(result);
      };
    },
  });
}
const url = testDatabaseUrl;
test('grouped worker stops when its receipt is removed by a database cascade', {
  skip: skipWithoutDisposableDatabase,
  timeout: 15000,
}, async () => {
  const namespace = `worker_delete_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(url), {
    max: 4,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  const shopId = randomUUID(),
    receiptId = randomUUID(),
    uploadId = randomUUID();
  const storagePath = `${shopId}/receipts/page.jpg`;
  try {
    await connection.unsafe(`create schema ${namespace};
      create table ${namespace}.receipts(like public.receipts including all);
      create table ${namespace}.media_uploads(like public.media_uploads including all);
      alter table ${namespace}.media_uploads add foreign key(receipt_id) references ${namespace}.receipts(id) on delete cascade;
      create table ${namespace}.shops(id uuid primary key);
      alter table ${namespace}.receipts add foreign key(shop_id) references ${namespace}.shops(id) on delete cascade;`);
    await connection`insert into shops(id) values(${shopId})`;
    await connection`insert into receipts(id,shop_id,status) values(${receiptId},${shopId},'pending')`;
    const sources = [
      {
        sourceId: randomUUID(),
        storagePath,
        contentType: 'image/jpeg',
        originalFilename: 'page.jpg',
        byteSize: 2,
      },
    ];
    await connection`insert into media_uploads(id,shop_id,kind,sources,receipt_id,queued_at)
      values(${uploadId},${shopId},'receipt',${connection.json(sources)},${receiptId},now())`;
    const database = drizzle(connection, { schema });
    const locked = deferred(),
      release = deferred(),
      associated = deferred();
    const deleting = connection.begin(async (tx) => {
      await tx`delete from shops where id=${shopId}`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const workerDb = observe(database, schema.mediaUploads, () =>
      asyncTestResult(() => {
        associated.resolve();
      }),
    );
    const data: MediaJobData = {
      uploadId,
      quotaLeaseToken: randomUUID(),
      shopId,
      uploadedBy: null,
      kind: 'receipt',
    };
    let extracted = 0;
    const working = runJob(
      data,
      {
        id: 'worker-delete',
        updateProgress: () => Promise.resolve(undefined),
      },
      {
        db: workerDb,
        getObjectBytes: () => {
          extracted++;
          return Promise.resolve(new Uint8Array([1, 2]));
        },
        extractReceipt: () => {
          assert.fail('deleted document must not be extracted');
        },
        extractRecipe: () =>
          assert.fail('deleted receipt must not be extracted as a recipe'),
        searchProductForCountry: () =>
          assert.fail('deleted receipt must not trigger a product lookup'),
      },
    );
    await associated.promise;
    release.resolve();
    await Promise.all([deleting, working]);
    assert.equal(extracted, 0);
    assert.equal(
      (await connection`select count(*)::int as count from receipts`)[0]?.count,
      0,
    );
    assert.equal(
      (await connection`select count(*)::int as count from media_uploads`)[0]
        ?.count,
      0,
    );
  } finally {
    await connection.unsafe(`drop schema if exists ${namespace} cascade`);
    await connection.end({ timeout: 5 });
  }
});
