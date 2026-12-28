import assert from 'node:assert/strict';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema/index.js';
import { orders } from '../src/db/schema/index.js';
import { OrdersAudit } from '../src/modules/orders/orders.audit.js';
import { OrdersPersistence } from '../src/modules/orders/orders.persistence.js';
import { OrdersService } from '../src/modules/orders/orders.service.js';
import { actorFor, SHOP_ID } from './support/nestOrdersApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { testDatabase } from './support/testDatabase.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const databaseUrl = testDatabaseUrl;
const ORDER_ID = '44444444-4444-4444-4444-444444444444';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Pause verification after its real SELECT completes. The competing operation
// then commits before verification issues its UPDATE, deterministically exposing
// a stale-read race without sleeps or a query-result fake.
function pauseAfterSelect(
  target: object,
  selected: ReturnType<typeof deferred>,
  resume: ReturnType<typeof deferred>,
): object {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      if (key === 'then') {
        return (
          resolve: (rows: unknown) => void,
          reject: (error: unknown) => void,
        ) => {
          Promise.resolve(object)
            .then(async (rows) => {
              selected.resolve();
              await resume.promise;
              return rows;
            })
            .then(resolve, reject);
        };
      }
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, object, args);
          if (result && typeof result === 'object') {
            return pauseAfterSelect(result, selected, resume);
          }
          return result;
        };
      }
      return value;
    },
  });
}

test('order verification cannot overwrite a concurrent cancellation, verification or physical deletion', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl), { max: 1 });
  const database = drizzle(connection, { schema });
  try {
    // These temporary tables are connection-local and never touch real tables.
    await connection`CREATE TEMP TABLE orders (LIKE public.orders INCLUDING DEFAULTS)`;
    for (const competitor of ['cancelled', 'delivered', 'deleted'] as const) {
      await connection`DELETE FROM orders`;
      await connection`INSERT INTO orders(id,order_number,shop_id,profit_snapshot) VALUES (${ORDER_ID},1,${SHOP_ID},0)`;
      const selected = deferred();
      const resume = deferred();
      const persistence = new OrdersPersistence(
        testDatabase({
          select: (...args: Parameters<typeof database.select>) =>
            pauseAfterSelect(database.select(...args), selected, resume),
          transaction: database.transaction.bind(database),
        }),
      );
      const service = new OrdersService(persistence, new OrdersAudit());

      const result = service.verify(actorFor(), ORDER_ID);
      await Promise.race([
        selected.promise,
        result.then(() => {
          throw new Error('Verification ended before its read barrier');
        }),
      ]);
      if (competitor === 'cancelled') {
        await connection`UPDATE orders SET status = 'cancelled', cancellation_made_items = false, cancelled_at = now() WHERE id = ${ORDER_ID}`;
      } else if (competitor === 'delivered') {
        await connection`UPDATE orders SET status = 'delivered' WHERE id = ${ORDER_ID}`;
      } else {
        await connection`DELETE FROM orders WHERE id = ${ORDER_ID}`;
      }
      resume.resolve();
      await assert.rejects(
        result,
        { statusCode: 409, code: 'CONFLICT' },
        `${competitor} must win over the stale verification`,
      );
      const [stored] = await database.select().from(orders);
      assert.equal(
        stored?.status,
        competitor === 'deleted' ? undefined : competitor,
      );
    }
  } finally {
    await connection.end();
  }
});
