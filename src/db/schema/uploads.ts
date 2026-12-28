import { sql } from 'drizzle-orm';
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { recipes } from './catalog.js';
import { MEDIA_KINDS } from './enums.js';
import { shops, users } from './identity.js';
import { receipts } from './receipts.js';

export interface SourcePreview {
  storagePath: string;
  contentType: 'image/webp';
  width: number;
  height: number;
}

export interface UploadSource {
  sourceId: string;
  storagePath: string;
  contentType: string;
  originalFilename: string | null;
  byteSize: number;
  preview?: SourcePreview;
}

export const mediaUploads = pgTable(
  'media_uploads',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    uploadedBy: uuid('uploaded_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    kind: text('kind', { enum: MEDIA_KINDS }).notNull(),
    sources: jsonb('sources').$type<UploadSource[]>().notNull(),
    receiptId: uuid('receipt_id').references(() => receipts.id, {
      onDelete: 'cascade',
    }),
    recipeId: uuid('recipe_id').references(() => recipes.id, {
      onDelete: 'cascade',
    }),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('media_uploads_shop_id_idx').on(t.shopId),
    check('media_uploads_kind_check', sql`${t.kind} IN ('receipt', 'recipe')`),
    check(
      'media_uploads_source_count',
      sql`jsonb_array_length(${t.sources}) BETWEEN 1 AND 5`,
    ),
  ],
).enableRLS();
