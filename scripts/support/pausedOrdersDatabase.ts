import type { Database } from '../../src/db/client.js';
import { shops } from '../../src/db/schema/index.js';
import type { OrdersTransaction } from '../../src/modules/orders/orders.persistence.js';

function invokeMethod(value: unknown, target: object): unknown {
  if (typeof value !== 'function') return value;
  return (...args: unknown[]) => {
    const result: unknown = Reflect.apply(value, target, args);
    return result;
  };
}

/** Test-only barrier just before invoice allocation, after every source read. */
export function pauseBeforeOrderWrite(database: Database) {
  let signalRead!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    signalRead = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let paused = false;
  let attempts = 0;
  const pause = async () => {
    if (paused) return;
    paused = true;
    signalRead();
    await released;
  };
  const gate = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (key === 'then' && typeof value === 'function') {
          return (...args: unknown[]) => {
            const pending: unknown = pause().then(() => {
              const result: unknown = Reflect.apply(value, target, args);
              return result;
            });
            return pending;
          };
        }
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result: unknown = Reflect.apply(value, target, args);
            if (result && typeof result === 'object') return gate(result);
            return result;
          };
        }
        return value;
      },
    });
  const wrapTransaction = <T extends object>(transaction: T): T =>
    new Proxy(transaction, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (property === 'update') {
          if (typeof value !== 'function') {
            throw new Error('Transaction update method is missing');
          }
          return (table: unknown) => {
            const query: unknown = Reflect.apply(value, target, [table]);
            if (table === shops && query && typeof query === 'object') {
              return gate(query);
            }
            return query;
          };
        }
        return invokeMethod(value, target);
      },
    });
  const wrapped = new Proxy(database, {
    get(target, key) {
      if (key === 'transaction') {
        return (
          operation: (tx: OrdersTransaction) => Promise<unknown>,
          config?: Parameters<Database['transaction']>[1],
        ) => {
          attempts++;
          const result: unknown = target.transaction(
            (tx) => operation(wrapTransaction(tx)),
            config,
          );
          return result;
        };
      }
      return invokeMethod(Reflect.get(target, key), target);
    },
  });
  return { database: wrapped, reached, release, attempts: () => attempts };
}
