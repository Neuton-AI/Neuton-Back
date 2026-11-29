import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { shops } from './identity.js';

export const shopBilling = pgTable('shop_billing', {
  shopId: uuid('shop_id').primaryKey().references(() => shops.id, { onDelete: 'cascade' }),
  plan: text('plan', { enum: ['free', 'solo', 'team'] }).notNull().default('free'),
  environment: text('environment', { enum: ['sandbox', 'live'] }),
  customerId: text('customer_id'),
  subscriptionId: text('subscription_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  planCheck: check('shop_billing_plan_check', sql`${t.plan} in ('free', 'solo', 'team')`),
  environmentCheck: check('shop_billing_environment_check', sql`${t.environment} is not null and ${t.environment} in ('sandbox', 'live') or (${t.environment} is null and ${t.customerId} is null and ${t.subscriptionId} is null)`),
  customerUnique: unique('shop_billing_customer_unique').on(t.environment, t.customerId),
  subscriptionUnique: unique('shop_billing_subscription_unique').on(t.environment, t.subscriptionId),
}));

export const receiptUsagePeriods = pgTable('receipt_usage_periods', {
  shopId: uuid('shop_id').notNull().references(() => shops.id, { onDelete: 'cascade' }),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  timezone: text('timezone').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.shopId, t.startsAt] }),
  bounds: check('receipt_usage_period_bounds', sql`${t.endsAt} > ${t.startsAt}`),
}));

export const documentUsage = pgTable('document_usage', {
  shopId: uuid('shop_id').notNull().references(() => shops.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['recipe', 'receipt'] }).notNull(),
  documentId: uuid('document_id').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true }),
  leaseToken: uuid('lease_token').notNull().defaultRandom(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  committedAt: timestamp('committed_at', { withTimezone: true }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.shopId, t.kind, t.documentId] }),
  period: foreignKey({
    name: 'document_usage_receipt_period_fk',
    columns: [t.shopId, t.periodStart],
    foreignColumns: [receiptUsagePeriods.shopId, receiptUsagePeriods.startsAt],
  }).onDelete('cascade'),
  category: check('document_usage_kind_period', sql`(${t.kind} = 'receipt' and ${t.periodStart} is not null) or (${t.kind} = 'recipe' and ${t.periodStart} is null)`),
  lifecycle: check('document_usage_lifecycle', sql`num_nonnulls(${t.leaseUntil}, ${t.committedAt}, ${t.releasedAt}) = 1`),
  usageIndex: index('document_usage_period_idx').on(t.shopId, t.kind, t.periodStart),
  leaseIndex: index('document_usage_lease_idx').on(t.leaseUntil).where(sql`${t.leaseUntil} is not null`),
}));
