import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import {
  type PaddleEnvironment,
  PaddleHttpError,
  paddleBillingMode,
  paddleRequest,
} from './paddleHttp.js';
import { paddleCustomerId, paddleTransactionId } from './paddleReader.js';

const customer = z.object({
  id: paddleCustomerId,
  email: z.string(),
  status: z.enum(['active', 'archived']),
  custom_data: z.object({ neuton_shop: z.string().optional() }).nullable(),
});
const purchaseSchema = z
  .object({
    id: paddleTransactionId,
    customer_id: paddleCustomerId.nullable(),
    status: z.enum([
      'draft',
      'ready',
      'billed',
      'paid',
      'completed',
      'canceled',
      'past_due',
    ]),
    origin: z.string(),
    items: z.array(
      z.object({
        price: z.object({ id: z.string() }),
        quantity: z.number().int(),
      }),
    ),
    custom_data: z
      .object({ neuton_checkout: z.string().optional() })
      .nullable(),
  })
  .transform(({ id, customer_id, status, origin, items, custom_data }) => ({
    id,
    customerId: customer_id,
    status,
    origin,
    priceId:
      items.length === 1 && items[0]?.quantity === 1
        ? items[0].price.id
        : undefined,
    reference: custom_data?.neuton_checkout,
  }));
type Purchase = z.infer<typeof purchaseSchema>;
type Binding = {
  customerId: string;
  priceId: string;
  providerReference: string;
};

export function validateCheckoutPurchase(
  purchase: Omit<Purchase, 'id'>,
  binding: Binding,
) {
  return (
    purchase.origin === 'api' &&
    purchase.customerId === binding.customerId &&
    purchase.priceId === binding.priceId &&
    purchase.reference === binding.providerReference
  );
}

export function createPaddleCheckoutApi(
  environment: PaddleEnvironment,
  key: string,
) {
  const mode = paddleBillingMode(environment);
  const request = paddleRequest(mode, key);
  const checkoutRequest = (
    path: string,
    method = 'GET',
    body?: unknown,
    attempt = 1,
  ): Promise<unknown> =>
    request(path, method, body, {
      operation: 'billing.checkout',
      attempt,
    });

  async function findCustomer(email: string, attempt = 1) {
    const params = new URLSearchParams({ email, status: 'active,archived' });
    const { data } = z
      .object({ data: z.array(customer) })
      .parse(
        await checkoutRequest(
          `/customers?${params.toString()}`,
          'GET',
          undefined,
          attempt,
        ),
      );
    return data.find((row) => row.email.toLowerCase() === email);
  }

  return {
    async customerForShop(shopId: string, email: string) {
      let result = await findCustomer(email, 1);
      if (!result) {
        try {
          result = z.object({ data: customer }).parse(
            await checkoutRequest(
              '/customers',
              'POST',
              {
                email,
                custom_data: { neuton_shop: shopId },
              },
              2,
            ),
          ).data;
        } catch (error) {
          if (!(error instanceof PaddleHttpError) || error.status !== 409)
            throw error;
          result = await findCustomer(email, 3);
        }
      }
      if (
        result?.status !== 'active' ||
        result.custom_data?.neuton_shop !== shopId
      ) {
        throw new AppError(
          409,
          'BILLING_EMAIL_IN_USE',
          'Use a billing email dedicated to this shop.',
        );
      }
      return result.id;
    },
    async createPurchase(binding: Binding) {
      return z.object({ data: purchaseSchema }).parse(
        await checkoutRequest('/transactions', 'POST', {
          customer_id: binding.customerId,
          items: [{ price_id: binding.priceId, quantity: 1 }],
          currency_code: 'USD',
          collection_mode: 'automatic',
          custom_data: { neuton_checkout: binding.providerReference },
        }),
      ).data;
    },
    async getPurchase(id: string) {
      const result = z
        .object({ data: purchaseSchema })
        .parse(
          await checkoutRequest(
            `/transactions/${paddleTransactionId.parse(id)}`,
          ),
        ).data;
      if (result.id !== id)
        throw new Error('Paddle returned a different transaction');
      return result;
    },
    async recoverPurchase(binding: Binding, attemptedAt: Date) {
      const params = new URLSearchParams({
        customer_id: binding.customerId,
        origin: 'api',
        per_page: '30',
        'created_at[GTE]': new Date(
          attemptedAt.getTime() - 60_000,
        ).toISOString(),
      });
      const matches: Purchase[] = [];
      for (let page = 0; page < 5; page++) {
        const { data, meta } = z
          .object({
            data: z.array(purchaseSchema),
            meta: z.object({ pagination: z.object({ has_more: z.boolean() }) }),
          })
          .parse(
            await checkoutRequest(
              `/transactions?${params.toString()}`,
              'GET',
              undefined,
              page + 1,
            ),
          );
        matches.push(
          ...data.filter((row) => validateCheckoutPurchase(row, binding)),
        );
        if (!meta.pagination.has_more) {
          if (matches.length > 1)
            throw new Error(
              'Paddle returned multiple transactions for one checkout',
            );
          return matches[0];
        }
        const last = data.at(-1);
        if (!last) break;
        params.set('after', last.id);
      }
      throw new Error('Paddle checkout lookup exceeded its page limit');
    },
    async cancelPurchase(id: string) {
      const result = z
        .object({ data: purchaseSchema })
        .parse(
          await checkoutRequest(
            `/transactions/${paddleTransactionId.parse(id)}`,
            'PATCH',
            { status: 'canceled' },
          ),
        ).data;
      if (result.id !== id)
        throw new Error('Paddle returned a different transaction');
      return result;
    },
  };
}

export type PaddleCheckoutApi = ReturnType<typeof createPaddleCheckoutApi>;
