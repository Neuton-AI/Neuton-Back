import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { SHOP_ROLES } from './enums.js';

export const users = pgTable('users', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  email: text('email').notNull(),
  passwordHash: text('password_hash'),
  securityVersion: integer('security_version').notNull().default(0),
  // Increment on link and unlink in the same transaction that locks the account.
  googleLinkRevision: integer('google_link_revision').notNull().default(0),
  fullName: text('full_name'),
  avatarUrl: text('avatar_url'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  emailUnique: uniqueIndex('users_email_unique').on(t.email),
  emailNormalized: check('users_email_normalized', sql`${t.email} = lower(btrim(${t.email}))`),
})).enableRLS();

export const googleIdentities = pgTable('google_identities', {
  userId: uuid('user_id').primaryKey(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
}, (t) => ({
  userForeignKey: foreignKey({
    name: 'google_identities_user_id_fkey', columns: [t.userId], foreignColumns: [users.id],
  }).onDelete('cascade'),
  issuerSubjectUnique: uniqueIndex('google_identities_issuer_subject_unique').on(t.issuer, t.subject),
  canonicalIssuer: check('google_identities_canonical_issuer', sql`${t.issuer} = 'https://accounts.google.com'`),
})).enableRLS();

export const shops = pgTable('shops', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  /**
   * High-water mark of this shop's order sequence (N-105).
   *
   * `POST /orders` increments it with a single `UPDATE … RETURNING` inside the
   * order's creation transaction, so the shop row doubles as the sequence lock:
   * concurrent creates queue on it and can neither duplicate nor skip a number,
   * and a rolled-back create takes its number back with it.
   */
  lastOrderNumber: integer('last_order_number').notNull().default(0),
  syncRevision: bigint('sync_revision', { mode: 'bigint' }).notNull().default(sql`0`),
  currency: char('currency', { length: 3 }).notNull().default('USD'),
  timezone: text('timezone').notNull().default('UTC'),
  storeAddress: text('store_address'),
  countryCode: varchar('country_code', { length: 2 }).notNull(),
  targetProfitMargin: numeric('target_profit_margin', { precision: 5, scale: 2 })
    .notNull()
    .default('0.00'),
  hourlyLaborCost: numeric('hourly_labor_cost', { precision: 10, scale: 2 })
    .notNull()
    .default('0.00'),
  deliveryBaseFee: numeric('delivery_base_fee', { precision: 10, scale: 2 })
    .notNull()
    .default('0.00'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  slugUnique: uniqueIndex('shops_slug_unique').on(t.slug),
  canonicalCountryCode: check('shops_country_code_canonical', sql`${t.countryCode} ~ '^[A-Z]{2}$'`),
})).enableRLS();

export const shopMembers = pgTable('shop_members', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  shopId: uuid('shop_id')
    .notNull()
    .references(() => shops.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  role: text('role', { enum: SHOP_ROLES }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  shopUserUnique: uniqueIndex('shop_members_shop_id_user_id_unique').on(t.shopId, t.userId),
  userIdx: index('shop_members_user_id_idx').on(t.userId),
})).enableRLS();

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  shopId: uuid('shop_id')
    .notNull()
    .references(() => shops.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  ipAddress: varchar('ip_address', { length: 45 }),
  eventType: text('event_type').notNull(),
  resourceId: uuid('resource_id'),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  shopCreatedIdx: index('audit_logs_shop_id_created_at_idx').on(t.shopId, t.createdAt),
})).enableRLS();

export type Shop = typeof shops.$inferSelect;
export type NewShop = typeof shops.$inferInsert;
export type ShopMember = typeof shopMembers.$inferSelect;
export type NewShopMember = typeof shopMembers.$inferInsert;
