import { z } from 'zod';
import { env } from '../../env.js';
import { planForPaddlePrice } from './paddlePrices.js';
import { paddleRequest, type PaddleEnvironment } from './paddleHttp.js';
import type { FailedRenewal, PaddleSubscription } from './paddleEntitlement.js';

export type { PaddleEnvironment } from './paddleHttp.js';
const apiKeys = { sandbox: env.PADDLE_SANDBOX_API_KEY, live: env.PADDLE_LIVE_API_KEY };
export const paddleTransactionId = z.string().regex(/^txn_[a-z0-9]{26}$/);
export const paddleSubscriptionId = z.string().regex(/^sub_[a-z0-9]{26}$/);
export const paddleCustomerId = z.string().regex(/^ctm_[a-z0-9]{26}$/);
const date = z.string().datetime({ offset: true }).transform((value) => new Date(value));
export const paddleBillingPeriod = z.object({ starts_at: date, ends_at: date })
  .refine(({ starts_at, ends_at }) => ends_at > starts_at)
  .transform(({ starts_at, ends_at }) => ({ startsAt: starts_at, endsAt: ends_at }));
const items = z.array(z.object({ price: z.object({ id: z.string() }), quantity: z.number().int() }));

function singlePrice(rows: z.infer<typeof items>) {
  return rows.length === 1 && rows[0]?.quantity === 1 ? rows[0].price.id : undefined;
}

const transaction = z.object({
  id: paddleTransactionId,
  subscription_id: paddleSubscriptionId.nullable(),
  customer_id: paddleCustomerId.nullable(),
  status: z.enum(['draft', 'ready', 'billed', 'paid', 'completed', 'canceled', 'past_due']),
  origin: z.string(),
  items,
  billing_period: paddleBillingPeriod.nullable(),
});
const failedTransaction = transaction.extend({
  status: z.literal('past_due'), origin: z.literal('subscription_recurring'), currency_code: z.literal('USD'),
  collection_mode: z.literal('automatic'),
  payments: z.array(z.object({ status: z.string(), created_at: date })),
});
const subscription = z.object({
  id: paddleSubscriptionId,
  customer_id: paddleCustomerId,
  status: z.enum(['active', 'past_due', 'canceled', 'paused', 'trialing']),
  items,
  current_billing_period: paddleBillingPeriod.nullable(),
  scheduled_change: z.object({ action: z.string(), effective_at: date }).nullable(),
  custom_data: z.record(z.string(), z.unknown()).nullable().optional(),
  next_billed_at: date.nullable().optional(),
});

export function createPaddleReader(environment: PaddleEnvironment, key: string) {
  const get = paddleRequest(environment, key);

  return {
    async getTransaction(id: string) {
      const result = z.object({ data: transaction }).parse(await get(`/transactions/${paddleTransactionId.parse(id)}`)).data;
      if (result.id !== id) throw new Error('Paddle returned a different transaction');
      return { ...result, priceId: singlePrice(result.items) };
    },
    async getSubscription(id: string): Promise<PaddleSubscription> {
      const result = z.object({ data: subscription }).parse(await get(`/subscriptions/${paddleSubscriptionId.parse(id)}`)).data;
      if (result.id !== id) throw new Error('Paddle returned a different subscription');
      const priceId = singlePrice(result.items);
      return {
        id: result.id,
        customerId: result.customer_id,
        status: result.status,
        plan: planForPaddlePrice(environment, priceId),
        priceId,
        downgradeReference: result.custom_data?.neuton_downgrade,
        nextBilledAt: result.next_billed_at,
        period: result.current_billing_period,
        cancellationAt: result.scheduled_change?.action === 'cancel' ? result.scheduled_change.effective_at : null,
      };
    },
    async listRenewals(subscriptionId: string, customer: string) {
      const filter = new URLSearchParams({
        subscription_id: paddleSubscriptionId.parse(subscriptionId), status: 'completed',
        origin: 'subscription_recurring', order_by: 'billed_at[DESC]', per_page: '30',
      });
      const { data } = z.object({ data: z.array(transaction) }).parse(await get(`/transactions?${filter}`));
      return data.flatMap((row) => {
        const plan = planForPaddlePrice(environment, singlePrice(row.items));
        return row.subscription_id === subscriptionId && row.customer_id === customer
          && row.status === 'completed' && row.origin === 'subscription_recurring' && row.billing_period && plan
          ? [{ id: row.id, plan, period: row.billing_period }] : [];
      });
    },
    async listRenewalFailures(subscriptionId: string, customer: string): Promise<FailedRenewal[]> {
      const filter = new URLSearchParams({
        subscription_id: paddleSubscriptionId.parse(subscriptionId), status: 'past_due',
        origin: 'subscription_recurring', order_by: 'id[DESC]', per_page: '30',
      });
      const { data } = z.object({ data: z.array(z.unknown()) }).parse(await get(`/transactions?${filter}`));
      return data.flatMap((row) => {
        const parsed = failedTransaction.safeParse(row);
        if (!parsed.success) return [];
        const value = parsed.data;
        const plan = planForPaddlePrice(environment, singlePrice(value.items));
        if (value.subscription_id !== subscriptionId || value.customer_id !== customer || !plan || !value.billing_period) return [];
        let failedAt: Date | undefined;
        for (const attempt of value.payments) {
          if (attempt.status === 'error' && (!failedAt || attempt.created_at < failedAt)) failedAt = attempt.created_at;
        }
        return failedAt ? [{ id: value.id, plan, period: value.billing_period, failedAt }] : [];
      });
    },
  };
}

export type PaddleReader = ReturnType<typeof createPaddleReader>;
export function configuredPaddleReaders() {
  const environments: PaddleEnvironment[] = ['sandbox', 'live'];
  return environments.flatMap((environment) => {
    const key = apiKeys[environment];
    return key ? [{ environment, reader: createPaddleReader(environment, key) }] : [];
  });
}
