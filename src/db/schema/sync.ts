import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { shops } from './identity.js';

export const documentVersions = pgTable(
  'document_versions',
  {
    shopId: uuid('shop_id').notNull(),
    kind: text('kind', { enum: ['receipt', 'recipe', 'order'] }).notNull(),
    id: uuid('id').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    changeRevision: bigint('change_revision', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    deleted: boolean('deleted').notNull().default(false),
  },
  (table) => [
    foreignKey({
      name: 'document_versions_shop_id_fkey',
      columns: [table.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    primaryKey({
      name: 'document_versions_pkey',
      columns: [table.shopId, table.kind, table.id],
    }),
    check(
      'document_versions_kind_check',
      sql`${table.kind} IN ('receipt', 'recipe', 'order')`,
    ),
    index('document_versions_shop_change_idx').on(
      table.shopId,
      table.changeRevision,
      table.kind,
      table.id,
    ),
  ],
).enableRLS();

export const documentMutations = pgTable(
  'document_mutations',
  {
    shopId: uuid('shop_id').notNull(),
    id: uuid('id').notNull(),
    userId: uuid('user_id').notNull(),
    request: jsonb('request').notNull(),
    response: jsonb('response'),
    status: integer('status').notNull().default(200),
  },
  (table) => [
    foreignKey({
      name: 'document_mutations_shop_id_fkey',
      columns: [table.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    primaryKey({
      name: 'document_mutations_pkey',
      columns: [table.shopId, table.id],
    }),
  ],
).enableRLS();
