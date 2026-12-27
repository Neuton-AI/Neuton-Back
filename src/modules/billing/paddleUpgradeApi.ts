import { z } from 'zod';
import type { BillingPeriod } from './paddleEntitlement.js';
import { type PaddleEnvironment, paddleRequest } from './paddleHttp.js';
import {
  paddleBillingPeriod,
  paddleCustomerId,
  paddleSubscriptionId,
  paddleTransactionId,
} from './paddleReader.js';

const items = z.array(
  z.object({ price: z.object({ id: z.string() }), quantity: z.number().int() }),
);
const customData = z.record(z.string(), z.unknown()).nullable();
const sourceSubscription = z.object({
  id: paddleSubscriptionId,
  customer_id: paddleCustomerId,
  status: z.string(),
  collection_mode: z.string(),
  currency_code: z.string(),
  items,
  current_billing_period: paddleBillingPeriod.nullable(),
  scheduled_change: z.unknown(),
  custom_data: customData,
  next_billed_at: z.string().optional().nullable(),
});
const money = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);
const totals = z.object({
  grand_total: money,
  balance: money,
  currency_code: z.literal('USD'),
});
const transactionPreview = z.object({ details: z.object({ totals }) });
const preview = z.object({
  customer_id: paddleCustomerId,
  immediate_transaction: transactionPreview,
  next_transaction: transactionPreview,
  recurring_transaction_details: z.object({ totals }),
});
const updateTransaction = z.object({
  id: paddleTransactionId,
  customer_id: paddleCustomerId,
  subscription_id: paddleSubscriptionId,
  origin: z.literal('subscription_update'),
  currency_code: z.literal('USD'),
  custom_data: customData,
  status: z.enum([
    'draft',
    'ready',
    'billed',
    'paid',
    'completed',
    'canceled',
    'past_due',
  ]),
  items,
  billing_period: paddleBillingPeriod,
});

export type UpgradeScope = {
  reference: string;
  customerId: string;
  subscriptionId: string;
  solo: string;
  team: string;
  period: BillingPeriod;
};
type Payload = ReturnType<typeof upgradePayload>;

export function sameBillingPeriod(first: BillingPeriod, second: BillingPeriod) {
  return (
    +first.startsAt === +second.startsAt && +first.endsAt === +second.endsAt
  );
}

export function upgradePayload(
  scope: UpgradeScope,
  metadata: Record<string, unknown> | null,
) {
  return {
    items: [{ price_id: scope.team, quantity: 1 }],
    proration_billing_mode: 'prorated_immediately',
    on_payment_failure: 'prevent_change',
    custom_data: { ...metadata, neuton_upgrade: scope.reference },
  };
}

export function matchUpgradeTransaction(value: unknown, scope: UpgradeScope) {
  const parsed = updateTransaction.safeParse(value);
  if (!parsed.success) return;
  const row = parsed.data;
  if (
    row.customer_id !== scope.customerId ||
    row.subscription_id !== scope.subscriptionId ||
    row.custom_data?.neuton_upgrade !== scope.reference ||
    !sameBillingPeriod(row.billing_period, scope.period) ||
    row.items.length !== 2 ||
    !row.items.some(
      ({ price, quantity }) => price.id === scope.team && quantity === 1,
    ) ||
    !row.items.some(
      ({ price, quantity }) => price.id === scope.solo && quantity === -1,
    )
  )
    return;
  return { id: row.id, status: row.status };
}

export function createPaddleUpgradeApi(
  environment: PaddleEnvironment,
  key: string,
) {
  const request = paddleRequest(environment, key);
  const mutate = paddleRequest(environment, key, 30_000);
  const path = (id: string) =>
    `/subscriptions/${paddleSubscriptionId.parse(id)}`;
  function parseSource(value: unknown, id: string) {
    const result = z.object({ data: sourceSubscription }).parse(value).data;
    if (result.id !== id)
      throw new Error('Paddle returned a different subscription');
    return result;
  }
  return {
    async source(id: string) {
      return parseSource(await request(path(id)), id);
    },
    async scheduleSolo(
      id: string,
      solo: string,
      reference: string,
      metadata: z.infer<typeof customData>,
    ) {
      const result = await mutate(path(id), 'PATCH', {
        items: [{ price_id: solo, quantity: 1 }],
        proration_billing_mode: 'do_not_bill',
        custom_data: { ...metadata, neuton_downgrade: reference },
      });
      return parseSource(result, id);
    },
    async preview(scope: UpgradeScope, payload: Payload) {
      const { data } = z
        .object({ data: preview })
        .parse(
          await request(
            path(scope.subscriptionId) + '/preview',
            'PATCH',
            payload,
          ),
        );
      if (data.customer_id !== scope.customerId)
        throw new Error('Paddle returned a different customer');
      return {
        dueNow: data.immediate_transaction.details.totals.balance,
        nextTotal: data.next_transaction.details.totals.grand_total,
        recurringTotal: data.recurring_transaction_details.totals.grand_total,
      };
    },
    async apply(subscriptionId: string, payload: Payload) {
      await mutate(path(subscriptionId), 'PATCH', payload);
    },
    async findPayment(scope: UpgradeScope) {
      const filters = new URLSearchParams({
        subscription_id: scope.subscriptionId,
        origin: 'subscription_update',
        order_by: 'id[DESC]',
        per_page: '30',
      });
      for (let page = 0; page < 5; page++) {
        const { data, meta } = z
          .object({
            data: z.array(z.unknown()),
            meta: z.object({
              pagination: z.object({ has_more: z.boolean() }),
            }),
          })
          .parse(await request(`/transactions?${filters.toString()}`));
        for (const row of data) {
          const matched = matchUpgradeTransaction(row, scope);
          if (matched) return matched;
        }
        if (!meta.pagination.has_more) return undefined;
        filters.set(
          'after',
          z.object({ id: paddleTransactionId }).parse(data.at(-1)).id,
        );
      }
      return undefined;
    },
  };
}
