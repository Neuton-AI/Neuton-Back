import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  lt,
  sql,
} from 'drizzle-orm';
import { type Database, db } from '../../db/client.js';
import {
  finishedStock,
  generalPrices,
  inventoryItems,
  orderItems,
  orderPayments,
  orders,
  recipeIngredients,
  recipes,
  shops,
} from '../../db/schema/index.js';
import type { Order } from '../../db/schema/orders.js';
import { priceAvailableToShop } from '../../lib/catalogLinks.js';
import { conflict, notFound } from '../../lib/errors.js';
import { lockInventoryRows } from '../../lib/inventory.js';
import { baseUnitsPerStockUnit } from '../../lib/inventoryBaseUnits.js';
import { money, quantity as qty, toNumber } from '../../lib/money.js';
import { recipeIngredientUnitCost } from '../../lib/recipeCostQuery.js';
import { escapeLikePattern } from '../../lib/recipeName.js';
import { retryTransaction } from '../../lib/transactionRetry.js';
import type {
  CreateOrderInput,
  ListOrdersInput,
  OrderDto,
  OrderTotals,
  PricedOrderItem,
  UpdateOrderInput,
} from './contracts.js';
export const ORDERS_DATABASE = Symbol('ORDERS_DATABASE');
export type OrdersTransaction = Parameters<
  Parameters<Database['transaction']>[0]
>[0];
export function mapOrder(order: Order): OrderDto {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    shopId: order.shopId,
    userId: order.userId,
    customerName: order.customerName,
    orderDate: order.orderDate.toISOString(),
    deliveryDate: order.deliveryDate ?? null,
    destinationAddress: order.destinationAddress,
    deliveryFee: order.deliveryFee,
    appliedProfitMargin: order.appliedProfitMargin,
    totalCost: order.totalCost,
    totalAmount: order.totalAmount,
    status: order.status,
    createdAt: order.createdAt.toISOString(),
  };
}
@Injectable()
export class OrdersPersistence {
  readonly database: Database | OrdersTransaction;

  constructor(
    @Inject(ORDERS_DATABASE) database: Database | OrdersTransaction = db,
  ) {
    this.database = database;
  }
  async runSerializable<T>(
    operation: (tx: OrdersTransaction) => Promise<T>,
  ): Promise<T> {
    return retryTransaction(() =>
      this.database.transaction(async (tx) => {
        await tx.setTransaction({ isolationLevel: 'serializable' });
        return operation(tx);
      }),
    );
  }
  async currentShop(shopId: string) {
    const [shop] = await this.database
      .select()
      .from(shops)
      .where(eq(shops.id, shopId))
      .limit(1);
    if (!shop) throw notFound('Shop not found');
    return shop;
  }
  async pricingInputs(shopId: string, recipeIds: string[]) {
    const recipeRows = await this.database
      .select()
      .from(recipes)
      .where(and(eq(recipes.shopId, shopId), inArray(recipes.id, recipeIds)))
      .orderBy(asc(recipes.id))
      .for('key share');
    const ingredientRows = await this.database
      .select({
        recipeId: recipeIngredients.recipeId,
        quantity: recipeIngredients.baseUnitAmount,
        averageUnitCost: recipeIngredientUnitCost,
      })
      .from(recipeIngredients)
      .innerJoin(shops, eq(shops.id, recipeIngredients.shopId))
      .leftJoin(
        inventoryItems,
        and(
          eq(inventoryItems.id, recipeIngredients.inventoryItemId),
          eq(inventoryItems.shopId, shopId),
        ),
      )
      .leftJoin(
        generalPrices,
        and(
          eq(generalPrices.id, recipeIngredients.generalPriceId),
          priceAvailableToShop(),
        ),
      )
      .where(
        and(
          eq(recipeIngredients.shopId, shopId),
          inArray(recipeIngredients.recipeId, recipeIds),
        ),
      );
    return { recipeRows, ingredientRows };
  }
  async list(shopId: string, query: ListOrdersInput) {
    const conditions = [eq(orders.shopId, shopId)];
    if (query.from) conditions.push(sql`${orders.orderDate} >= ${query.from}`);
    if (query.to) conditions.push(sql`${orders.orderDate} <= ${query.to}`);
    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`;
      conditions.push(sql`${orders.customerName} ILIKE ${pattern} ESCAPE '\\'`);
    }
    if (query.status) conditions.push(eq(orders.status, query.status));
    const rows = await this.database
      .select()
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.orderDate), desc(orders.orderNumber))
      .limit(query.limit)
      .offset(query.offset);
    const totalRows = await this.database
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(...conditions));
    return { rows, total: totalRows[0]?.count ?? 0 };
  }
  async find(shopId: string, id: string) {
    const [order] = await this.database
      .select()
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.shopId, shopId)))
      .limit(1);
    if (!order) throw notFound('Order not found');
    return order;
  }
  async paymentHistory(shopId: string, ids: string[]) {
    if (!ids.length)
      return new Map<string, (typeof orderPayments.$inferSelect)[]>();
    const rows = await this.database
      .select(getTableColumns(orderPayments))
      .from(orderPayments)
      .innerJoin(
        orders,
        and(eq(orders.id, orderPayments.orderId), eq(orders.shopId, shopId)),
      )
      .where(inArray(orderPayments.orderId, ids))
      .orderBy(
        asc(orderPayments.occurredAt),
        asc(orderPayments.recordedAt),
        asc(orderPayments.id),
      );
    const history = new Map<string, typeof rows>();
    for (const row of rows) {
      const payments = history.get(row.orderId);
      if (payments) payments.push(row);
      else history.set(row.orderId, [row]);
    }
    return history;
  }
  async detailLines(shopId: string, id: string) {
    return this.database
      .select({
        id: orderItems.id,
        recipeId: orderItems.recipeId,
        name: orderItems.recipeName,
        quantity: orderItems.quantity,
        costComplete: orderItems.costComplete,
        unitCost: orderItems.unitCost,
        unitPrice: orderItems.unitPrice,
      })
      .from(orderItems)
      .where(and(eq(orderItems.orderId, id), eq(orderItems.shopId, shopId)))
      .orderBy(asc(orderItems.id));
  }
  async stockAdded(shopId: string, orderId: string) {
    return this.database
      .select({ ...getTableColumns(finishedStock) })
      .from(finishedStock)
      .innerJoin(orderItems, eq(orderItems.id, finishedStock.sourceOrderItemId))
      .where(
        and(eq(finishedStock.shopId, shopId), eq(orderItems.orderId, orderId)),
      )
      .orderBy(asc(finishedStock.sourceOrderItemId));
  }
  async create(
    shopId: string,
    userId: string,
    body: CreateOrderInput & { orderDate: Date },
    priced: PricedOrderItem[],
    totals: OrderTotals,
    transaction?: OrdersTransaction,
  ) {
    const write = async (tx: OrdersTransaction) => {
      const [counter] = await tx
        .update(shops)
        .set({ lastOrderNumber: sql`${shops.lastOrderNumber} + 1` })
        .where(eq(shops.id, shopId))
        .returning({ lastOrderNumber: shops.lastOrderNumber });
      if (!counter)
        throw new Error('Shop row missing while allocating order number');
      const inserted = await tx
        .insert(orders)
        .values({
          orderNumber: counter.lastOrderNumber,
          shopId: shopId,
          userId: userId,
          customerName: body.customerName,
          orderDate: body.orderDate,
          deliveryDate: body.deliveryDate,
          destinationAddress: body.destinationAddress,
          deliveryFee: money(totals.deliveryFee),
          appliedProfitMargin:
            priced[0]?.appliedProfitMargin !== undefined
              ? priced[0].appliedProfitMargin.toFixed(2)
              : null,
          totalCost: money(totals.totalCost),
          totalAmount: money(totals.totalAmount),
          profitSnapshot: money(totals.netProfit),
          status: 'processing',
        })
        .returning();
      const order = inserted[0];
      if (!order) throw new Error('Order insert returned no row');
      await tx.insert(orderItems).values(
        priced.map((item) => ({
          shopId: shopId,
          orderId: order.id,
          recipeId: item.recipeId,
          recipeName: item.name,
          quantity: qty(item.quantity),
          costComplete: item.costComplete,
          unitCost: money(item.unitCost),
          unitPrice: money(item.unitPrice),
        })),
      );
      return order;
    };
    return transaction ? write(transaction) : this.database.transaction(write);
  }
  async edit(
    order: Order,
    body: UpdateOrderInput,
    saved: { id: string; quantity: number }[],
    added: PricedOrderItem[],
    removedIds: string[],
    totals: OrderTotals,
    profitSnapshot: string,
  ) {
    const changed = await this.database
      .update(orders)
      .set({
        customerName: body.customerName,
        destinationAddress: body.destinationAddress,
        orderDate: body.orderDate,
        deliveryDate: body.deliveryDate,
        deliveryFee: money(totals.deliveryFee),
        totalAmount: money(totals.totalAmount),
        totalCost: money(totals.totalCost),
        profitSnapshot,
      })
      .where(
        and(
          eq(orders.id, order.id),
          eq(orders.shopId, order.shopId),
          eq(orders.status, 'processing'),
        ),
      )
      .returning({ id: orders.id });
    if (!changed.length)
      throw conflict('Only processing orders can be edited.');

    const lineScope = and(
      eq(orderItems.orderId, order.id),
      eq(orderItems.shopId, order.shopId),
    );
    if (removedIds.length) {
      await this.database
        .delete(orderItems)
        .where(and(lineScope, inArray(orderItems.id, removedIds)));
    }
    for (const line of saved) {
      await this.database
        .update(orderItems)
        .set({ quantity: qty(line.quantity) })
        .where(and(lineScope, eq(orderItems.id, line.id)));
    }
    if (added.length) {
      await this.database.insert(orderItems).values(
        added.map((item) => ({
          shopId: order.shopId,
          orderId: order.id,
          recipeId: item.recipeId,
          recipeName: item.name,
          quantity: qty(item.quantity),
          costComplete: item.costComplete,
          unitCost: money(item.unitCost),
          unitPrice: money(item.unitPrice),
        })),
      );
    }
  }
  async verify(shopId: string, id: string) {
    return this.database.transaction(async (tx) => {
      const [updated] = await tx
        .update(orders)
        .set({ status: 'delivered' })
        .where(
          and(
            eq(orders.id, id),
            eq(orders.shopId, shopId),
            eq(orders.status, 'processing'),
          ),
        )
        .returning();
      if (updated) await this.deductRecipeInventory(tx, shopId, id);
      return updated;
    });
  }
  private async deductRecipeInventory(
    tx: OrdersTransaction,
    shopId: string,
    orderId: string,
  ) {
    const requirements = await tx
      .select({
        itemId: recipeIngredients.inventoryItemId,
        baseUnit: recipeIngredients.baseUnit,
        amount: sql<string>`sum(${recipeIngredients.baseUnitAmount} * ${orderItems.quantity} / ${recipes.yieldQuantity})`,
      })
      .from(orderItems)
      .innerJoin(
        recipes,
        and(eq(recipes.id, orderItems.recipeId), eq(recipes.shopId, shopId)),
      )
      .innerJoin(
        recipeIngredients,
        and(
          eq(recipeIngredients.recipeId, recipes.id),
          eq(recipeIngredients.shopId, shopId),
        ),
      )
      .where(
        and(
          eq(orderItems.orderId, orderId),
          eq(orderItems.shopId, shopId),
          isNotNull(recipeIngredients.inventoryItemId),
          isNotNull(recipeIngredients.baseUnit),
          gt(recipeIngredients.baseUnitAmount, '0'),
          lt(recipeIngredients.baseUnitAmount, 'NaN'),
          gt(orderItems.quantity, '0'),
          lt(orderItems.quantity, 'NaN'),
          gt(recipes.yieldQuantity, '0'),
          lt(recipes.yieldQuantity, 'NaN'),
        ),
      )
      .groupBy(recipeIngredients.inventoryItemId, recipeIngredients.baseUnit);
    const stock = await lockInventoryRows(
      tx,
      requirements.map((row) => row.itemId).filter((id) => id !== null),
      shopId,
    );
    for (const { itemId, baseUnit, amount } of requirements) {
      if (!itemId) continue;
      const item = stock.get(itemId);
      if (!item || item.unit == null || baseUnit !== item.baseUnit) continue;
      const current = toNumber(item.currentQuantity);
      if (current <= 0) continue;
      const ratio = baseUnitsPerStockUnit(
        item.unit,
        item.baseUnit,
        current,
        toNumber(item.baseUnitAmount),
      );
      if (ratio === null) continue;
      const remaining = Math.max(current * ratio - toNumber(amount), 0);
      await tx
        .update(inventoryItems)
        .set({
          currentQuantity: qty(remaining / ratio),
          baseUnitAmount: qty(remaining),
          updatedAt: new Date(),
        })
        .where(
          and(eq(inventoryItems.id, itemId), eq(inventoryItems.shopId, shopId)),
        );
    }
  }
  async undoDelivery(shopId: string, id: string) {
    const [updated] = await this.database
      .update(orders)
      .set({ status: 'processing' })
      .where(
        and(
          eq(orders.id, id),
          eq(orders.shopId, shopId),
          eq(orders.status, 'delivered'),
        ),
      )
      .returning({ id: orders.id });
    if (!updated)
      throw conflict('Only a Delivered order can have its delivery undone.');
  }
  async insertPayment(
    order: Order,
    payment: Pick<
      typeof orderPayments.$inferInsert,
      'kind' | 'amount' | 'occurredAt' | 'recordedByUserId'
    >,
  ) {
    await this.database
      .insert(orderPayments)
      .values({ ...payment, orderId: order.id });
    await this.database
      .update(orders)
      .set({ status: order.status })
      .where(and(eq(orders.id, order.id), eq(orders.shopId, order.shopId)));
  }
}
