import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import { shopBilling } from '../../db/schema/billing.js';
import { shopMembers } from '../../db/schema/identity.js';
import { env } from '../../env.js';
import { AppError, forbidden } from '../../lib/errors.js';
import { httpsUrlSchema } from '../../lib/urlSchema.js';
import type { ActorContext } from '../identity/contracts.js';
import { renewalGraceDeadline } from './paddleEntitlement.js';
import { type PaddleEnvironment, paddleRequest } from './paddleHttp.js';
import { paddleCustomerId, paddleSubscriptionId } from './paddleReader.js';

const portalHosts = {
  sandbox: 'sandbox-customer-portal.paddle.com',
  live: 'customer-portal.paddle.com',
};
const keys = {
  sandbox: env.PADDLE_SANDBOX_API_KEY,
  live: env.PADDLE_LIVE_API_KEY,
};
const portalResponse = z.object({
  data: z.object({
    customer_id: paddleCustomerId,
    urls: z.object({
      general: z.object({ overview: httpsUrlSchema }),
      subscriptions: z.array(
        z.object({
          id: paddleSubscriptionId,
          update_subscription_payment_method: httpsUrlSchema.optional(),
        }),
      ),
    }),
  }),
});
const unavailable = () =>
  new AppError(
    503,
    'BILLING_PORTAL_UNAVAILABLE',
    'Could not open the Paddle billing portal. Try again.',
  );
type Store = Pick<Database, 'select'>;
type Destination = 'overview' | 'payment';

function readCustomer(database: Store, shopId: string) {
  return database
    .select({
      environment: shopBilling.environment,
      customerId: shopBilling.customerId,
      subscriptionId: shopBilling.subscriptionId,
      status: shopBilling.providerStatus,
      cancellationAt: shopBilling.cancellationAt,
      renewalFailedAt: shopBilling.renewalFailedAt,
    })
    .from(shopBilling)
    .where(eq(shopBilling.shopId, shopId));
}

export async function readPortalOptions(
  database: Store,
  shopId: string,
  now: Date,
) {
  const [customer] = await readCustomer(database, shopId);
  if (
    !customer?.customerId ||
    !customer.environment ||
    !keys[customer.environment]
  )
    return;
  const recoverable =
    (customer.status === 'active' || customer.status === 'past_due') &&
    (!customer.cancellationAt || customer.cancellationAt > now);
  return {
    cancellationAt:
      customer.status === 'canceled' ? null : customer.cancellationAt,
    paymentReviewAt:
      recoverable && customer.renewalFailedAt
        ? renewalGraceDeadline(customer.renewalFailedAt)
        : null,
  };
}

async function requireOwner(database: Store, actor: ActorContext) {
  const [member] = await database
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(
      and(
        eq(shopMembers.shopId, actor.shop.id),
        eq(shopMembers.userId, actor.user.id),
      ),
    );
  if (member?.role !== 'owner')
    throw forbidden('Only a shop owner can open the billing portal');
}

async function paddlePortalUrl(
  environment: PaddleEnvironment,
  key: string,
  customerId: string,
  subscriptionId: string | null,
  destination: Destination,
) {
  try {
    const request = paddleRequest(environment, key);
    const { data } = portalResponse.parse(
      await request(
        `/customers/${paddleCustomerId.parse(customerId)}/portal-sessions`,
        'POST',
        {
          subscription_ids: subscriptionId
            ? [paddleSubscriptionId.parse(subscriptionId)]
            : [],
        },
      ),
    );
    if (data.customer_id !== customerId) throw unavailable();
    const link =
      destination === 'overview'
        ? data.urls.general.overview
        : data.urls.subscriptions.find((item) => item.id === subscriptionId)
            ?.update_subscription_payment_method;
    if (!link) throw unavailable();
    const url = new URL(link);
    if (
      url.origin !== `https://${portalHosts[environment]}` ||
      url.username ||
      url.password ||
      !url.searchParams.get('token')
    ) {
      throw unavailable();
    }
    return url.href;
  } catch {
    throw unavailable();
  }
}

export async function openPortal(
  database: Store,
  actor: ActorContext,
  destination: Destination,
) {
  if (actor.role !== 'owner')
    throw forbidden('Only a shop owner can open the billing portal');
  await requireOwner(database, actor);
  const [customer] = await readCustomer(database, actor.shop.id);
  if (!customer?.environment || !customer.customerId) {
    throw new AppError(
      409,
      'BILLING_CUSTOMER_MISSING',
      'This shop does not have a Paddle billing account yet.',
    );
  }
  const key = keys[customer.environment];
  if (!key) throw unavailable();
  const subscriptionId =
    customer.status === 'canceled' ? null : customer.subscriptionId;
  if (destination === 'payment' && !subscriptionId) throw unavailable();
  const url = await paddlePortalUrl(
    customer.environment,
    key,
    customer.customerId,
    subscriptionId,
    destination,
  );
  const [current] = await readCustomer(database, actor.shop.id);
  await requireOwner(database, actor);
  if (
    current?.environment !== customer.environment ||
    current.customerId !== customer.customerId ||
    current.subscriptionId !== customer.subscriptionId ||
    (destination === 'payment' && current.status === 'canceled')
  ) {
    throw unavailable();
  }
  return { url };
}
