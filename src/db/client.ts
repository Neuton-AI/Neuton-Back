import { getTableName, is, Table } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../env.js';
import { instrumentPostgres } from '../telemetry/database.js';
import * as schema from './schema/index.js';

export const sql = postgres(env.DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 15,
  prepare: false,
  debug: false,
  onnotice: () => undefined,
});

const tables = Object.values(schema)
  .filter((value) => is(value, Table))
  .map(getTableName);
instrumentPostgres(sql, new Set(tables));

export const db = drizzle(sql, { schema });

export type Database = Omit<typeof db, '$client'>;
