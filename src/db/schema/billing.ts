import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { shops, users } from './identity.js';

export const shopBilling = pgTable(
  'shop_billing',
  {
    shopId: uuid('shop_id').primaryKey(),
    plan: text('plan', { enum: ['free', 'solo', 'team'] })
      .notNull()
      .default('free'),
    environment: text('environment', { enum: ['sandbox', 'live'] }),
    customerId: text('customer_id'),
    subscriptionId: text('subscription_id'),
    providerStatus: text('provider_status', {
      enum: ['active', 'past_due', 'canceled', 'paused', 'trialing'],
    }),
    paymentId: text('payment_id'),
    paidPlan: text('paid_plan', { enum: ['solo', 'team'] }),
    paidFrom: timestamp('paid_from', { withTimezone: true }),
    paidThrough: timestamp('paid_through', { withTimezone: true }),
    accessUntil: timestamp('access_until', { withTimezone: true }),
    cancellationAt: timestamp('cancellation_at', { withTimezone: true }),
    renewalFailureId: text('renewal_failure_id'),
    renewalFailedAt: timestamp('renewal_failed_at', { withTimezone: true }),
    refundCancelAt: timestamp('refund_cancel_at', { withTimezone: true }),
    reconcileAt: timestamp('reconcile_at', { withTimezone: true }),
    projectionVersion: integer('projection_version').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'shop_billing_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    check(
      'shop_billing_plan_check',
      sql`${t.plan} in ('free', 'solo', 'team')`,
    ),
    check(
      'shop_billing_environment_check',
      sql`${t.environment} is not null and ${t.environment} in ('sandbox', 'live') or (${t.environment} is null and ${t.customerId} is null and ${t.subscriptionId} is null)`,
    ),
    unique('shop_billing_customer_unique').on(t.environment, t.customerId),
    unique('shop_billing_subscription_unique').on(
      t.environment,
      t.subscriptionId,
    ),
    unique('shop_billing_payment_unique').on(t.environment, t.paymentId),
    index('shop_billing_reconcile_due_idx')
      .on(t.environment, t.reconcileAt)
      .where(sql`${t.reconcileAt} is not null`),
    check(
      'shop_billing_renewal_failure_check',
      sql`
    num_nonnulls(${t.renewalFailureId}, ${t.renewalFailedAt}) = 0 or
    (num_nonnulls(${t.renewalFailureId}, ${t.renewalFailedAt}) = 2 and ${t.paymentId} is not null)`,
    ),
    check(
      'shop_billing_paid_period_check',
      sql`
    num_nonnulls(${t.paymentId}, ${t.paidPlan}, ${t.paidFrom}, ${t.paidThrough}) = 0 or
    (num_nonnulls(${t.paymentId}, ${t.paidPlan}, ${t.paidFrom}, ${t.paidThrough}) = 4
      and ${t.paidPlan} in ('solo', 'team') and ${t.paidThrough} > ${t.paidFrom})`,
    ),
  ],
);

export const paddleCheckoutIntents = pgTable(
  'paddle_checkout_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull(),
    ownerId: uuid('owner_id'),
    environment: text('environment', { enum: ['sandbox', 'live'] }).notNull(),
    priceId: text('price_id').notNull(),
    customerId: text('customer_id').notNull(),
    transactionId: text('transaction_id'),
    providerReference: uuid('provider_reference').notNull().defaultRandom(),
    createAttemptedAt: timestamp('create_attempted_at', { withTimezone: true }),
    confirmationPending: boolean('confirmation_pending')
      .notNull()
      .default(false),
    reconcileAt: timestamp('reconcile_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'paddle_checkout_intents_owner_id_fkey',
      columns: [t.ownerId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'paddle_checkout_intents_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    check(
      'paddle_checkout_environment_check',
      sql`${t.environment} in ('sandbox', 'live')`,
    ),
    unique('paddle_checkout_transaction_unique').on(
      t.environment,
      t.transactionId,
    ),
    uniqueIndex('paddle_checkout_open_shop_idx')
      .on(t.shopId)
      .where(sql`${t.closedAt} is null`),
    index('paddle_checkout_reconcile_due_idx')
      .on(t.environment, t.reconcileAt)
      .where(
        sql`${t.closedAt} is null and (${t.transactionId} is not null or ${t.createAttemptedAt} is not null)`,
      ),
  ],
).enableRLS();

export const paddleUpgrades = pgTable(
  'paddle_upgrades',
  {
    shopId: uuid('shop_id').primaryKey(),
    id: uuid('id').notNull(),
    ownerId: uuid('owner_id'),
    environment: text('environment', { enum: ['sandbox', 'live'] }).notNull(),
    customerId: text('customer_id').notNull(),
    subscriptionId: text('subscription_id').notNull(),
    soloPriceId: text('solo_price_id').notNull(),
    teamPriceId: text('team_price_id').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    dueNow: integer('due_now').notNull(),
    nextTotal: integer('next_total').notNull(),
    recurringTotal: integer('recurring_total').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status', {
      enum: ['quoted', 'confirming', 'declined', 'failed', 'completed'],
    }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'paddle_upgrades_owner_id_fkey',
      columns: [t.ownerId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'paddle_upgrades_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    check(
      'paddle_upgrades_environment_check',
      sql`${t.environment} in ('sandbox', 'live')`,
    ),
    check('paddle_upgrades_check', sql`${t.periodEnd} > ${t.periodStart}`),
    check('paddle_upgrades_due_now_check', sql`${t.dueNow} > 0`),
    check('paddle_upgrades_next_total_check', sql`${t.nextTotal} >= 0`),
    check(
      'paddle_upgrades_recurring_total_check',
      sql`${t.recurringTotal} >= 0`,
    ),
    check(
      'paddle_upgrades_status_check',
      sql`${t.status} in ('quoted', 'confirming', 'declined', 'failed', 'completed')`,
    ),
  ],
).enableRLS();

export const paddleDowngrades = pgTable(
  'paddle_downgrades',
  {
    shopId: uuid('shop_id').primaryKey(),
    id: uuid('id').notNull(),
    ownerId: uuid('owner_id'),
    environment: text('environment', { enum: ['sandbox', 'live'] }).notNull(),
    subscriptionId: text('subscription_id').notNull(),
    customerId: text('customer_id').notNull(),
    soloPriceId: text('solo_price_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    status: text('status', {
      enum: ['confirming', 'scheduled', 'failed', 'closed'],
    }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'paddle_downgrades_owner_id_fkey',
      columns: [t.ownerId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'paddle_downgrades_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    check(
      'paddle_downgrades_environment_check',
      sql`${t.environment} in ('sandbox', 'live')`,
    ),
    check(
      'paddle_downgrades_status_check',
      sql`${t.status} in ('confirming', 'scheduled', 'failed', 'closed')`,
    ),
    check('paddle_downgrades_check', sql`${t.effectiveAt} > ${t.requestedAt}`),
  ],
).enableRLS();

export const paddleAdjustments = pgTable(
  'paddle_adjustments',
  {
    environment: text('environment', { enum: ['sandbox', 'live'] }).notNull(),
    id: text('id').notNull(),
    subscriptionId: text('subscription_id').notNull(),
    customerId: text('customer_id').notNull(),
    transactionId: text('transaction_id').notNull(),
    action: text('action', {
      enum: [
        'credit',
        'refund',
        'chargeback',
        'chargeback_reverse',
        'chargeback_warning',
        'chargeback_warning_reverse',
        'credit_reverse',
      ],
    }).notNull(),
    adjustmentType: text('adjustment_type', { enum: ['full', 'partial'] }),
    status: text('status', {
      enum: ['pending_approval', 'approved', 'rejected', 'reversed'],
    }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: 'paddle_adjustments_pkey',
      columns: [t.environment, t.id],
    }),
    check(
      'paddle_adjustments_environment_check',
      sql`${t.environment} in ('sandbox', 'live')`,
    ),
    check(
      'paddle_adjustments_action_check',
      sql`${t.action} in ('credit', 'refund', 'chargeback', 'chargeback_reverse', 'chargeback_warning', 'chargeback_warning_reverse', 'credit_reverse')`,
    ),
    check(
      'paddle_adjustments_type_check',
      sql`${t.adjustmentType} is null or ${t.adjustmentType} in ('full', 'partial')`,
    ),
    check(
      'paddle_adjustments_status_check',
      sql`${t.status} in ('pending_approval', 'approved', 'rejected', 'reversed')`,
    ),
    index('paddle_adjustments_transaction_idx').on(
      t.environment,
      t.transactionId,
    ),
  ],
).enableRLS();

export const receiptUsagePeriods = pgTable(
  'receipt_usage_periods',
  {
    shopId: uuid('shop_id').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    timezone: text('timezone').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'receipt_usage_periods_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    primaryKey({
      name: 'receipt_usage_periods_pkey',
      columns: [t.shopId, t.startsAt],
    }),
    check('receipt_usage_period_bounds', sql`${t.endsAt} > ${t.startsAt}`),
  ],
);

export const documentUsage = pgTable(
  'document_usage',
  {
    shopId: uuid('shop_id').notNull(),
    kind: text('kind', { enum: ['recipe', 'receipt'] }).notNull(),
    documentId: uuid('document_id').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true }),
    leaseToken: uuid('lease_token').notNull().defaultRandom(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    committedAt: timestamp('committed_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'document_usage_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('cascade'),
    primaryKey({
      name: 'document_usage_pkey',
      columns: [t.shopId, t.kind, t.documentId],
    }),
    foreignKey({
      name: 'document_usage_receipt_period_fk',
      columns: [t.shopId, t.periodStart],
      foreignColumns: [
        receiptUsagePeriods.shopId,
        receiptUsagePeriods.startsAt,
      ],
    }).onDelete('cascade'),
    check(
      'document_usage_kind_period',
      sql`(${t.kind} = 'receipt' and ${t.periodStart} is not null) or (${t.kind} = 'recipe' and ${t.periodStart} is null)`,
    ),
    check(
      'document_usage_lifecycle',
      sql`num_nonnulls(${t.leaseUntil}, ${t.committedAt}, ${t.releasedAt}) = 1`,
    ),
    index('document_usage_period_idx').on(t.shopId, t.kind, t.periodStart),
    index('document_usage_lease_idx')
      .on(t.leaseUntil)
      .where(sql`${t.leaseUntil} is not null`),
  ],
);

export const paddleEventInbox = pgTable(
  'paddle_event_inbox',
  {
    environment: text('environment', { enum: ['sandbox', 'live'] }).notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    occurredAt: timestamp('occurred_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    availableAt: timestamp('available_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({
      name: 'paddle_event_inbox_pkey',
      columns: [t.environment, t.eventId],
    }),
    check(
      'paddle_event_inbox_environment',
      sql`${t.environment} in ('sandbox', 'live')`,
    ),
    check(
      'paddle_event_inbox_lease',
      sql`(${t.leaseToken} is null) = (${t.leaseUntil} is null)`,
    ),
    index('paddle_event_inbox_due_idx')
      .on(t.environment, t.availableAt, t.receivedAt)
      .where(sql`${t.processedAt} is null`),
  ],
).enableRLS();
