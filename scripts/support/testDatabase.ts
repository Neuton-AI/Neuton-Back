import { drizzle } from 'drizzle-orm/postgres-js';
import type { Database } from '../../src/db/client.js';
import * as schema from '../../src/db/schema/index.js';

export function testDatabase(fake: object): Database {
  return new Proxy<Database>(drizzle.mock({ schema }), {
    get(target, key) {
      const value: unknown = Reflect.get(fake, key);
      if (value !== undefined) {
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result: unknown = Reflect.apply(value, fake, args);
            return result;
          };
        }
        return value;
      }
      const fallback: unknown = Reflect.get(target, key);
      return fallback;
    },
  });
}
