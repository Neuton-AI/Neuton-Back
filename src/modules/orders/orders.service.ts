import { Inject, Injectable, Optional } from '@nestjs/common';
import { recordAudit } from '../../lib/audit.js';
import { AppError, badRequest, conflict } from '../../lib/errors.js';
import { money, toNumber } from '../../lib/money.js';
import {
  calculateOrderPricing,
  calculateOrderTotals,
  calculateUnitCost,
} from '../../lib/pricing.js';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type {
  CancellationDecision,
  CancelOrderOutput,
  CreateOrderInput,
  CreateOrderOutput,
  ListOrdersInput,
  ListOrdersOutput,
  OrderDetailOutput,
  OrderMutationOutput,
  PricedOrderItem,
  PublicOrderResponse,
  RecordPaymentInput,
  RecordRefundInput,
  UpdateOrderInput,
} from './contracts.js';
import { cancelProcessingOrder } from './order-cancellation.persistence.js';
import { minorUnits, summarizeOrderPayments } from './order-payment-summary.js';
import { projectOrderResponse } from './order-response.js';
import { type OrderReviewState, reviewOrder } from './order-review.js';
import { OrdersAudit } from './orders.audit.js';
import {
  mapOrder,
  OrdersPersistence,
  type OrdersTransaction,
} from './orders.persistence.js';

const MAX_ORDER_MONEY = 99_999_999.99;

function assertOrderTotalsWithinBounds(
  totals: { totalAmount: number; totalCost: number; netProfit: number },
  profitSnapshot?: string,
): void {
  const totalAmount = Number(money(totals.totalAmount));
  const totalCost = Number(money(totals.totalCost));
  const netProfit =
    profitSnapshot !== undefined
      ? Number(profitSnapshot)
      : Number(money(totals.netProfit));
  if (
    !Number.isFinite(totalAmount) ||
    !Number.isFinite(totalCost) ||
    !Number.isFinite(netProfit) ||
    totalAmount < 0 ||
    totalCost < 0 ||
    totalAmount > MAX_ORDER_MONEY ||
    totalCost > MAX_ORDER_MONEY ||
    Math.abs(netProfit) > MAX_ORDER_MONEY
  ) {
    throw badRequest('Order total exceeds the supported amount.');
  }
}

function validateLinePricing(retailPrice: number, knownUnitCost: number): void {
  if (
    !Number.isFinite(retailPrice) ||
    retailPrice < 0 ||
    retailPrice > 99_999_999.99 ||
    !Number.isFinite(knownUnitCost) ||
    knownUnitCost < 0 ||
    Number(money(knownUnitCost)) > 99_999_999.99
  ) {
    throw new AppError(
      400,
      'ORDER_PRICING_UNAVAILABLE',
      'Recipe pricing is outside the supported amount range.',
    );
  }
}

function isDeliveryBeforeOrder(
  deliveryDate: string,
  orderDate: Date,
  timeZone: string,
): boolean {
  const options: Intl.DateTimeFormatOptions = {
    calendar: 'gregory',
    era: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch (cause) {
    if (!(cause instanceof RangeError)) throw cause;
    formatter = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: 'UTC',
    });
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(orderDate).map(({ type, value }) => [type, value]),
  );
  if (parts.era === 'BC') return false;
  const orderDay =
    Number(parts.year) * 10000 + Number(parts.month) * 100 + Number(parts.day);
  return Number(deliveryDate.replaceAll('-', '')) < orderDay;
}

const ORDERS_COMMIT_EFFECTS = Symbol('ORDERS_COMMIT_EFFECTS');
export type AfterCommit = (effect: () => Promise<void>) => void;
@Injectable()
export class OrdersService {
  private transaction?: OrdersTransaction;
  readonly persistence: OrdersPersistence;
  readonly audit: OrdersAudit;
  private readonly deferEffect?: AfterCommit;

  constructor(
    @Inject(OrdersPersistence) persistence: OrdersPersistence,
    @Inject(OrdersAudit) audit: OrdersAudit,
    @Optional() @Inject(ORDERS_COMMIT_EFFECTS) deferEffect?: AfterCommit,
  ) {
    this.persistence = persistence;
    this.audit = audit;
    this.deferEffect = deferEffect;
  }
  inTransaction(
    transaction: OrdersTransaction,
    afterCommit: AfterCommit,
  ): OrdersService {
    const service = new OrdersService(
      new OrdersPersistence(transaction),
      this.audit,
      afterCommit,
    );
    service.transaction = transaction;
    return service;
  }
  private async committed(effect: () => Promise<void>) {
    if (this.deferEffect) this.deferEffect(effect);
    else await effect();
  }
  async list(
    actor: ActorContext,
    query: ListOrdersInput,
  ): Promise<PublicOrderResponse<ListOrdersOutput>> {
    requireShopPermission(actor, 'orders.view');
    const { rows, total } = await this.persistence.list(actor.shop.id, query);
    const history = await this.persistence.paymentHistory(
      actor.shop.id,
      rows.map((order) => order.id),
    );
    return projectOrderResponse(actor, {
      orders: rows.map((order) => ({
        ...mapOrder(order),
        netProfit: toNumber(order.profitSnapshot),
        paymentSummary: summarizeOrderPayments(
          order.status,
          order.totalAmount,
          history.get(order.id) ?? [],
        ),
      })),
      total,
    });
  }
  async detail(
    actor: ActorContext,
    id: string,
  ): Promise<PublicOrderResponse<OrderDetailOutput>> {
    requireShopPermission(actor, 'orders.view');
    return projectOrderResponse(actor, await this.readDetail(actor, id));
  }
  private async readDetail(
    actor: ActorContext,
    id: string,
  ): Promise<OrderDetailOutput> {
    const order = await this.persistence.find(actor.shop.id, id);
    const [items, history, stock] = await Promise.all([
      this.persistence.detailLines(actor.shop.id, id),
      this.persistence.paymentHistory(actor.shop.id, [id]),
      order.cancellationMadeItems === true
        ? this.persistence.stockAdded(actor.shop.id, id)
        : [],
    ]);
    const payments = history.get(id) ?? [];
    return {
      order: {
        ...mapOrder(order),
        items: items.map((item) => ({
          id: item.id,
          recipeId: item.recipeId,
          name: item.name,
          quantity: item.quantity,
          costComplete: item.costComplete,
          unitCost: item.unitCost,
          unitPrice: item.unitPrice,
        })),
        netProfit: toNumber(order.profitSnapshot),
        paymentSummary: summarizeOrderPayments(
          order.status,
          order.totalAmount,
          payments,
        ),
        paymentHistory: payments.map((payment) => ({
          id: payment.id,
          kind: payment.kind,
          amount: payment.amount,
          occurredAt: payment.occurredAt.toISOString(),
          recordedAt: payment.recordedAt.toISOString(),
          recordedByUserId: payment.recordedByUserId,
        })),
        cancellationMadeItems: order.cancellationMadeItems,
        cancelledAt: order.cancelledAt?.toISOString() ?? null,
        cancelledByUserId: order.cancelledByUserId ?? null,
        stockAdded: stock.map((row) => ({
          id: row.id,
          recipeId: row.recipeId,
          sourceOrderItemId: row.sourceOrderItemId,
          quantityAdded: row.quantityAdded,
          quantityRemaining: row.quantityRemaining,
          unitCost: row.unitCost,
          costComplete: row.costComplete,
          createdAt: row.createdAt.toISOString(),
        })),
      },
    };
  }
  async create(
    actor: ActorContext,
    body: CreateOrderInput,
  ): Promise<CreateOrderOutput> {
    requireShopPermission(actor, 'orders.create');
    if (!this.transaction) {
      const effects: Array<() => Promise<void>> = [];
      const result = await this.persistence.runSerializable((tx) => {
        effects.length = 0;
        return this.inTransaction(tx, (effect) => effects.push(effect)).create(
          actor,
          body,
        );
      });
      for (const effect of effects) await effect();
      return result;
    }
    const shop = await this.persistence.currentShop(actor.shop.id);
    const orderDate = body.orderDate ?? new Date();
    if (isDeliveryBeforeOrder(body.deliveryDate, orderDate, shop.timezone)) {
      throw badRequest('Delivery date must be on or after the order date.');
    }
    const priced = await this.priceNewLines(
      shop,
      body.items,
      body.confirmedUnavailableRecipeIds,
    );
    const totals = calculateOrderTotals({
      items: priced,
      deliveryFee: body.deliveryFee,
    });
    assertOrderTotalsWithinBounds(totals);
    const created = await this.persistence.create(
      shop.id,
      actor.user.id,
      { ...body, orderDate },
      priced,
      totals,
      this.transaction,
    );
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'ORDER_CREATED',
        resourceId: created.id,
        ipAddress: actor.ipAddress,
        metadata: { totalAmount: totals.totalAmount, items: priced.length },
      });
    });
    return { order: mapOrder(created), totals };
  }
  private async priceNewLines(
    shop: Awaited<ReturnType<OrdersPersistence['currentShop']>>,
    items: CreateOrderInput['items'],
    confirmedUnavailableRecipeIds?: string[],
    retainedCount = 0,
  ): Promise<PricedOrderItem[]> {
    if (!items.length) return [];
    const { recipeRows, ingredientRows } = await this.persistence.pricingInputs(
      shop.id,
      items.map((item) => item.recipeId),
    );
    const states: OrderReviewState[] = [];
    const priced: PricedOrderItem[] = [];
    for (const item of items) {
      const recipe = recipeRows.find((row) => row.id === item.recipeId);
      if (!recipe) {
        states.push({ recipeId: item.recipeId, reason: 'NOT_FOUND' });
        continue;
      }
      if (!recipe.isActive || recipe.status !== 'verified') {
        states.push({
          recipeId: item.recipeId,
          reason: recipe.isActive ? 'UNVERIFIED' : 'INACTIVE',
        });
        continue;
      }
      const breakdown = calculateUnitCost({
        ingredients: ingredientRows
          .filter((row) => row.recipeId === recipe.id)
          .map((row) => ({
            quantity: row.quantity,
            averageUnitCost: row.averageUnitCost,
          })),
        prepTimeMinutes: recipe.prepTimeMinutes,
        hourlyLaborCost: shop.hourlyLaborCost,
        yieldQuantity: recipe.yieldQuantity,
      });
      const { orderPricing, orderPricingError } = calculateOrderPricing(
        breakdown,
        shop.targetProfitMargin,
        recipe.targetMarginPct,
      );
      if (!orderPricing) {
        throw new AppError(
          400,
          'INVALID_RECIPE_YIELD',
          orderPricingError?.message ?? 'Recipe pricing is unavailable.',
        );
      }
      const retailPrice = Number(orderPricing.unitPrice);
      const knownUnitCost = Number(orderPricing.unitCost);
      validateLinePricing(retailPrice, knownUnitCost);
      states.push({
        recipeId: recipe.id,
        reason: null,
        name: recipe.name,
        unitPrice: orderPricing.unitPrice,
        costComplete: orderPricing.costComplete,
      });
      priced.push({
        recipeId: recipe.id,
        name: recipe.name,
        quantity: item.quantity,
        unitCost: knownUnitCost,
        unitPrice: retailPrice,
        costComplete: orderPricing.costComplete,
        appliedProfitMargin: toNumber(
          recipe.targetMarginPct ?? shop.targetProfitMargin,
        ),
      });
    }
    reviewOrder(
      { items, confirmedUnavailableRecipeIds },
      states,
      retainedCount,
    );
    return priced;
  }

  async edit(
    actor: ActorContext,
    id: string,
    body: UpdateOrderInput,
  ): Promise<OrderDetailOutput> {
    requireShopPermission(actor, 'orders.edit');
    const order = await this.persistence.find(actor.shop.id, id);
    if (order.status !== 'processing')
      throw conflict('Only processing orders can be edited.');
    const shop = await this.persistence.currentShop(actor.shop.id);
    const deliveryDate =
      body.deliveryDate === undefined ? order.deliveryDate : body.deliveryDate;
    if (
      (body.deliveryDate !== undefined || body.orderDate) &&
      deliveryDate &&
      isDeliveryBeforeOrder(
        deliveryDate,
        body.orderDate ?? order.orderDate,
        shop.timezone,
      )
    ) {
      throw badRequest('Delivery date must be on or after the order date.');
    }

    const items = await this.persistence.detailLines(shop.id, id);
    const byId = new Map(items.map((line) => [line.id, line]));
    const retained = body.items
      .filter((line) => 'lineId' in line)
      .map((line) => {
        const item = byId.get(line.lineId);
        if (!item)
          throw badRequest('A saved line does not belong to this order.');
        return { ...item, quantity: line.quantity };
      });
    const newLines = body.items.filter((line) => 'recipeId' in line);
    const added = await this.priceNewLines(
      shop,
      newLines,
      body.confirmedUnavailableRecipeIds,
      retained.length,
    );
    const retainedIds = new Set(retained.map((line) => line.id));
    const removedIds = items
      .filter((line) => !retainedIds.has(line.id))
      .map((line) => line.id);
    const changed = retained.filter(
      (line) => line.quantity !== Number(byId.get(line.id)?.quantity),
    );
    const linesChanged =
      changed.length > 0 || removedIds.length > 0 || added.length > 0;
    const totals = calculateOrderTotals({
      deliveryFee: body.deliveryFee,
      items: [
        ...retained.map((line) => ({
          quantity: line.quantity,
          unitCost: toNumber(line.unitCost),
          unitPrice: toNumber(line.unitPrice),
          costComplete: line.costComplete,
        })),
        ...added,
      ],
    });
    let profitSnapshot = order.profitSnapshot;
    if (linesChanged) {
      profitSnapshot = money(totals.netProfit);
    } else {
      totals.totalCost = toNumber(order.totalCost);
      totals.totalAmount = Number(
        money(
          toNumber(order.totalAmount) -
            toNumber(order.deliveryFee) +
            body.deliveryFee,
        ),
      );
    }
    assertOrderTotalsWithinBounds(totals, profitSnapshot);
    await this.persistence.edit(
      order,
      body,
      changed,
      added,
      removedIds,
      totals,
      profitSnapshot,
    );
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: shop.id,
        userId: actor.user.id,
        eventType: 'ORDER_UPDATED',
        resourceId: id,
        ipAddress: actor.ipAddress,
        metadata: {
          totalAmount: totals.totalAmount,
          items: retained.length + added.length,
        },
      });
    });
    return this.readDetail(actor, id);
  }

  async verify(actor: ActorContext, id: string): Promise<OrderMutationOutput> {
    requireShopPermission(actor, 'orders.mark_delivered');
    const order = await this.persistence.find(actor.shop.id, id);
    if (order.status !== 'processing')
      throw badRequest(`Order is already ${order.status}`);
    const next = await this.persistence.verify(actor.shop.id, id);
    if (!next)
      throw conflict(
        'Order changed during verification; reload before retrying',
      );
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'ORDER_DELIVERED',
        resourceId: id,
        ipAddress: actor.ipAddress,
        metadata: { from: 'processing', to: 'delivered' },
      });
    });
    return { order: mapOrder(next) };
  }
  async undoDelivery(
    actor: ActorContext,
    id: string,
  ): Promise<OrderDetailOutput> {
    requireShopPermission(actor, 'orders.undo_delivery');
    if (!this.transaction)
      throw new Error('Undo delivery requires a transaction');
    await this.persistence.undoDelivery(actor.shop.id, id);
    await recordAudit(
      {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'ORDER_DELIVERY_UNDONE',
        resourceId: id,
        ipAddress: actor.ipAddress,
        metadata: { from: 'delivered', to: 'processing' },
      },
      this.transaction,
    );
    return this.readDetail(actor, id);
  }
  async recordPayment(
    actor: ActorContext,
    id: string,
    input: RecordPaymentInput,
  ): Promise<OrderDetailOutput> {
    requireShopPermission(actor, 'payments.record');
    if (!this.transaction)
      throw new Error('Recording a payment requires a transaction');
    const order = await this.persistence.find(actor.shop.id, id);
    if (order.status !== 'processing')
      throw conflict('Only Processing orders can receive payments.');
    const history = await this.persistence.paymentHistory(actor.shop.id, [id]);
    const summary = summarizeOrderPayments(
      order.status,
      order.totalAmount,
      history.get(id) ?? [],
    );
    if (minorUnits(input.amount) > minorUnits(summary.balanceDue)) {
      throw conflict('The payment exceeds the current balance due.');
    }
    await this.persistence.insertPayment(order, {
      ...input,
      recordedByUserId: actor.user.id,
    });
    const eventType =
      input.kind === 'deposit'
        ? 'ORDER_DEPOSIT_RECEIVED'
        : 'ORDER_PAYMENT_RECEIVED';
    await recordAudit(
      {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType,
        resourceId: order.id,
        ipAddress: actor.ipAddress,
        metadata: {
          kind: input.kind,
          amount: input.amount,
          occurredAt: input.occurredAt.toISOString(),
        },
      },
      this.transaction,
    );
    return this.readDetail(actor, id);
  }
  async recordRefund(
    actor: ActorContext,
    id: string,
    input: RecordRefundInput,
  ): Promise<OrderDetailOutput> {
    requireShopPermission(actor, 'payments.record_refund');
    if (!this.transaction)
      throw new Error('Recording a refund requires a transaction');
    const order = await this.persistence.find(actor.shop.id, id);
    if (order.status !== 'cancelled')
      throw conflict('Only Canceled orders can have a refund recorded.');
    const history = await this.persistence.paymentHistory(actor.shop.id, [id]);
    const summary = summarizeOrderPayments(
      order.status,
      order.totalAmount,
      history.get(id) ?? [],
    );
    if (summary.status !== 'pending_refund')
      throw conflict('This order has no refund due.');
    await this.persistence.insertPayment(order, {
      kind: 'refund',
      amount: summary.refundDue,
      occurredAt: input.occurredAt,
      recordedByUserId: actor.user.id,
    });
    await recordAudit(
      {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'ORDER_REFUNDED',
        resourceId: order.id,
        ipAddress: actor.ipAddress,
        metadata: {
          amount: summary.refundDue,
          occurredAt: input.occurredAt.toISOString(),
        },
      },
      this.transaction,
    );
    return this.readDetail(actor, id);
  }
  async cancel(
    actor: ActorContext,
    id: string,
    decision: CancellationDecision,
  ): Promise<CancelOrderOutput> {
    requireShopPermission(actor, 'orders.cancel');
    if (!this.transaction)
      throw new Error('Order cancellation requires a transaction');
    const outcome = await cancelProcessingOrder(
      this.transaction,
      {
        shopId: actor.shop.id,
        orderId: id,
        userId: actor.user.id,
        ipAddress: actor.ipAddress,
      },
      decision,
    );
    if (outcome === 'deleted') return { outcome, orderId: id };
    const { order } = await this.readDetail(actor, id);
    return { outcome, order, stockAdded: order.stockAdded };
  }
}
