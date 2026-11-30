import { z } from 'zod';
import { env } from '../../env.js';
import { planForPaddlePrice } from './paddlePrices.js';

export type PaddleEnvironment = 'sandbox' | 'live';
const apiHosts = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};
const apiKeys = { sandbox: env.PADDLE_SANDBOX_API_KEY, live: env.PADDLE_LIVE_API_KEY };
export const paddleTransactionId = z.string().regex(/^txn_[a-z0-9]{26}$/);
export const paddleSubscriptionId = z.string().regex(/^sub_[a-z0-9]{26}$/);
const customerId = z.string().regex(/^ctm_[a-z0-9]{26}$/);
const date = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const period = z.object({ starts_at: date, ends_at: date })
  .refine(({ starts_at, ends_at }) => ends_at > starts_at)
  .transform(({ starts_at, ends_at }) => ({ startsAt: starts_at, endsAt: ends_at }));
const items = z.array(z.object({ price: z.object({ id: z.string() }), quantity: z.number().int() }));

function singlePrice(rows: z.infer<typeof items>) {
  return rows.length === 1 && rows[0]?.quantity === 1 ? rows[0].price.id : undefined;
}

const transaction = z.object({
  id: paddleTransactionId,
  subscription_id: paddleSubscriptionId.nullable(),
  customer_id: customerId.nullable(),
  status: z.enum(['draft', 'ready', 'billed', 'paid', 'completed', 'canceled', 'past_due']),
  origin: z.string(),
  items,
  billing_period: period.nullable(),
});
const subscription = z.object({
  id: paddleSubscriptionId,
  customer_id: customerId,
  status: z.enum(['active', 'past_due', 'canceled', 'paused', 'trialing']),
  items,
  current_billing_period: period.nullable(),
  scheduled_change: z.object({ action: z.string(), effective_at: date }).nullable(),
});

export function createPaddleReader(environment: PaddleEnvironment, key: string) {
  async function get(path: string): Promise<unknown> {
    const response = await fetch(new URL(path, apiHosts[environment]), {
      headers: { Authorization: `Bearer ${key}`, 'Paddle-Version': '1' },
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error(`Paddle read failed with HTTP ${response.status}`);
    return response.json();
  }

  return {
    async getTransaction(id: string) {
      const result = z.object({ data: transaction }).parse(await get(`/transactions/${paddleTransactionId.parse(id)}`)).data;
      if (result.id !== id) throw new Error('Paddle returned a different transaction');
      return { ...result, priceId: singlePrice(result.items) };
    },
    async getSubscription(id: string) {
      const result = z.object({ data: subscription }).parse(await get(`/subscriptions/${paddleSubscriptionId.parse(id)}`)).data;
      if (result.id !== id) throw new Error('Paddle returned a different subscription');
      return {
        id: result.id,
        customerId: result.customer_id,
        status: result.status,
        plan: planForPaddlePrice(environment, singlePrice(result.items)),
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
