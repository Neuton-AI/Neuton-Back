import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { recipes } from './catalog.js';
import { shops, users } from './identity.js';

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    orderNumber: integer('order_number').notNull(),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    customerName: text('customer_name'),
    orderDate: timestamp('order_date', { withTimezone: true })
      .notNull()
      .defaultNow(),
    deliveryDate: date('delivery_date', { mode: 'string' }),
    destinationAddress: text('destination_address'),
    deliveryFee: numeric('delivery_fee', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
    appliedProfitMargin: numeric('applied_profit_margin', {
      precision: 5,
      scale: 2,
    }),
    totalCost: numeric('total_cost', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
    totalAmount: numeric('total_amount', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
    profitSnapshot: numeric('profit_snapshot', {
      precision: 10,
      scale: 2,
    }).notNull(),
    status: text('status').notNull().default('processing'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cancellationMadeItems: boolean('cancellation_made_items'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledByUserId: uuid('cancelled_by_user_id'),
  },
  (t) => [
    foreignKey({
      name: 'orders_cancelled_by_user_id_fkey',
      columns: [t.cancelledByUserId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    index('orders_shop_id_order_date_idx').on(t.shopId, t.orderDate),
    index('orders_shop_id_status_idx').on(t.shopId, t.status),
    check(
      'orders_cancellation_details_check',
      sql`(
    (${t.status} = 'cancelled' AND ${t.cancellationMadeItems} IS NOT NULL AND ${t.cancelledAt} IS NOT NULL)
    OR (${t.status} <> 'cancelled' AND ${t.cancellationMadeItems} IS NULL AND ${t.cancelledAt} IS NULL AND ${t.cancelledByUserId} IS NULL)
  )`,
    ),
    uniqueIndex('orders_shop_id_order_number_unique').on(
      t.shopId,
      t.orderNumber,
    ),
  ],
).enableRLS();

export const orderPayments = pgTable(
  'order_payments',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    orderId: uuid('order_id').notNull(),
    kind: text('kind', { enum: ['deposit', 'payment', 'refund'] }).notNull(),
    amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    recordedByUserId: uuid('recorded_by_user_id'),
  },
  (t) => [
    foreignKey({
      name: 'order_payments_order_id_fkey',
      columns: [t.orderId],
      foreignColumns: [orders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_payments_recorded_by_user_id_fkey',
      columns: [t.recordedByUserId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    index('order_payments_order_id_idx').on(t.orderId),
    uniqueIndex('order_payments_one_refund_per_order')
      .on(t.orderId)
      .where(sql`${t.kind} = 'refund'`),
    check(
      'order_payments_kind_check',
      sql`${t.kind} IN ('deposit', 'payment', 'refund')`,
    ),
    check(
      'order_payments_positive_amount',
      sql`${t.amount} > 0 AND ${t.amount} <> 'NaN'::numeric`,
    ),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    recipeId: uuid('recipe_id')
      .notNull()
      .references(() => recipes.id, { onDelete: 'restrict' }),
    recipeName: text('recipe_name').notNull(),
    quantity: numeric('quantity', { precision: 12, scale: 3 })
      .notNull()
      .default('1'),
    costComplete: boolean('cost_complete').notNull(),
    unitCost: numeric('unit_cost', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
    unitPrice: numeric('unit_price', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
  },
  (t) => [
    index('order_items_order_id_idx').on(t.orderId),
    uniqueIndex('order_items_stock_source_unique').on(
      t.id,
      t.shopId,
      t.recipeId,
    ),
  ],
).enableRLS();

export const finishedStock = pgTable(
  'finished_stock',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id').notNull(),
    recipeId: uuid('recipe_id').notNull(),
    sourceOrderItemId: uuid('source_order_item_id').notNull(),
    quantityAdded: integer('quantity_added').notNull(),
    quantityRemaining: integer('quantity_remaining').notNull(),
    unitCost: numeric('unit_cost', { precision: 10, scale: 2 }).notNull(),
    costComplete: boolean('cost_complete').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'finished_stock_recipe_id_fkey',
      columns: [t.recipeId],
      foreignColumns: [recipes.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'finished_stock_shop_id_fkey',
      columns: [t.shopId],
      foreignColumns: [shops.id],
    }).onDelete('restrict'),
    index('finished_stock_shop_id_idx').on(t.shopId),
    uniqueIndex('finished_stock_source_line_unique').on(t.sourceOrderItemId),
    foreignKey({
      name: 'finished_stock_source_line_fk',
      columns: [t.sourceOrderItemId, t.shopId, t.recipeId],
      foreignColumns: [orderItems.id, orderItems.shopId, orderItems.recipeId],
    }).onDelete('restrict'),
    check(
      'finished_stock_quantities_check',
      sql`${t.quantityAdded} > 0 AND ${t.quantityRemaining} BETWEEN 0 AND ${t.quantityAdded}`,
    ),
  ],
);

export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type OrderItem = typeof orderItems.$inferSelect;
export type NewOrderItem = typeof orderItems.$inferInsert;
