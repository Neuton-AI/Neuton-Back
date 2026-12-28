import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  finishedStock,
  orderItems,
  orderPayments,
  orders,
  recipes,
} from '../../db/schema/index.js';
import { recordAudit } from '../../lib/audit.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import type { CancellationDecision } from './contracts.js';
import type { OrdersTransaction } from './orders.persistence.js';

export async function cancelProcessingOrder(
  tx: OrdersTransaction,
  actor: {
    shopId: string;
    userId: string;
    orderId: string;
    ipAddress?: string;
  },
  decision: CancellationDecision,
): Promise<'cancelled' | 'deleted'> {
  const { shopId, orderId } = actor;
  const orderScope = and(eq(orders.id, orderId), eq(orders.shopId, shopId));
  const [order] = await tx
    .select({ status: orders.status })
    .from(orders)
    .where(orderScope)
    .for('update');
  if (!order) throw notFound('Order not found');
  if (order.status !== 'processing')
    throw conflict('Only Processing orders can be canceled.');

  const quantities = new Map(
    decision.stockItems.map((item) => [item.orderItemId, item.quantity]),
  );
  if (
    (!decision.madeItems && quantities.size > 0) ||
    quantities.size !== decision.stockItems.length
  ) {
    throw badRequest(
      'Finished stock must contain unique order lines and requires that items were made.',
    );
  }
  const stock = [];
  if (quantities.size) {
    const lines = await tx
      .select({
        id: orderItems.id,
        recipeId: orderItems.recipeId,
        quantity: orderItems.quantity,
        unitCost: orderItems.unitCost,
        costComplete: orderItems.costComplete,
      })
      .from(orderItems)
      .innerJoin(
        recipes,
        and(eq(recipes.id, orderItems.recipeId), eq(recipes.shopId, shopId)),
      )
      .where(
        and(
          eq(orderItems.shopId, shopId),
          eq(orderItems.orderId, orderId),
          inArray(orderItems.id, [...quantities.keys()]),
        ),
      );
    if (lines.length !== quantities.size)
      throw badRequest('Each finished item must belong to this order.');
    for (const line of lines) {
      const quantity = quantities.get(line.id);
      if (
        quantity === undefined ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > Math.floor(Number(line.quantity))
      ) {
        throw badRequest(
          'Finished quantity must be a whole number within the quantity ordered.',
        );
      }
      stock.push({
        shopId,
        recipeId: line.recipeId,
        sourceOrderItemId: line.id,
        quantityAdded: quantity,
        quantityRemaining: quantity,
        unitCost: line.unitCost,
        costComplete: line.costComplete,
      });
    }
  }

  const [receipt] = await tx
    .select({ id: orderPayments.id })
    .from(orderPayments)
    .where(eq(orderPayments.orderId, orderId))
    .limit(1);
  let outcome: 'cancelled' | 'deleted' = 'cancelled';
  if (!decision.madeItems && !receipt) {
    await tx.delete(orders).where(orderScope);
    outcome = 'deleted';
  } else {
    await tx
      .update(orders)
      .set({
        status: 'cancelled',
        cancellationMadeItems: decision.madeItems,
        cancelledAt: sql`now()`,
        cancelledByUserId: actor.userId,
      })
      .where(orderScope);
    if (stock.length) await tx.insert(finishedStock).values(stock);
  }
  await recordAudit(
    {
      shopId,
      userId: actor.userId,
      resourceId: orderId,
      ipAddress: actor.ipAddress,
      eventType: 'ORDER_CANCELLED',
      metadata: { from: 'processing', outcome },
    },
    tx,
  );
  return outcome;
}
