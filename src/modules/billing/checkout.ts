import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleCheckoutIntents, shopBilling } from '../../db/schema/billing.js';
import { shopMembers } from '../../db/schema/identity.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { env } from '../../env.js';
import { AppError, badRequest, forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import {
  createPaddleCheckoutApi,
  type PaddleCheckoutApi,
  validateCheckoutPurchase,
} from './paddleCheckoutApi.js';
import { type PaddleEnvironment, PaddleHttpError } from './paddleHttp.js';
import { paddlePriceForPlan, planForPaddlePrice } from './paddlePrices.js';
import type { CheckoutIntent } from './paddleProjection.js';
import { lockShopQuota } from './quota.persistence.js';

type PaidPlan = 'solo' | 'team';
type Purchase = Awaited<ReturnType<PaddleCheckoutApi['getPurchase']>>;
type Config = {
  environment: PaddleEnvironment;
  clientToken: string;
  api: PaddleCheckoutApi;
};
type Store = Pick<Database, 'select' | 'update'>;
const configuredEnvironment = env.PADDLE_CHECKOUT_ENVIRONMENT;

export function checkoutPurchasesEnabled() {
  const setting = process.env.BILLING_CHECKOUT_ENABLED;
  if (typeof setting !== 'string' || setting.trim() === '') return true;
  return ['1', 'true', 'yes', 'on'].includes(setting.trim().toLowerCase());
}
const credentials = {
  sandbox: {
    key: env.PADDLE_SANDBOX_API_KEY,
    clientToken: env.PADDLE_SANDBOX_CLIENT_TOKEN,
  },
  live: {
    key: env.PADDLE_LIVE_API_KEY,
    clientToken: env.PADDLE_LIVE_CLIENT_TOKEN,
  },
};
const existingSubscription = (
  billing: typeof shopBilling.$inferSelect | undefined,
) => Boolean(billing?.subscriptionId && billing.providerStatus !== 'canceled');
const openById = (id: string) =>
  and(eq(paddleCheckoutIntents.id, id), isNull(paddleCheckoutIntents.closedAt));

export function configuredCheckout(): Config | undefined {
  if (!configuredEnvironment) return undefined;
  const { key, clientToken } = credentials[configuredEnvironment];
  if (key && clientToken) {
    return {
      environment: configuredEnvironment,
      clientToken,
      api: createPaddleCheckoutApi(configuredEnvironment, key),
    };
  }
  return undefined;
}

export function configuredPaddleCheckoutApi(environment: PaddleEnvironment) {
  const { key } = credentials[environment];
  return key ? createPaddleCheckoutApi(environment, key) : undefined;
}

async function checkoutRows(database: Store, shopId: string) {
  const [billing] = await database
    .select()
    .from(shopBilling)
    .where(eq(shopBilling.shopId, shopId));
  const [intent] = await database
    .select()
    .from(paddleCheckoutIntents)
    .where(
      and(
        eq(paddleCheckoutIntents.shopId, shopId),
        isNull(paddleCheckoutIntents.closedAt),
      ),
    );
  return { billing, intent };
}

export async function readCheckoutOptions(
  database: Store,
  shopId: string,
  config: Config | undefined,
) {
  const { billing, intent } = await checkoutRows(database, shopId);
  const environmentMatches =
    config &&
    (!billing?.environment || billing.environment === config.environment) &&
    (!intent || intent.environment === config.environment);
  const purchasesOpen = checkoutPurchasesEnabled();
  const availablePlans =
    purchasesOpen && environmentMatches && !existingSubscription(billing)
      ? (['solo', 'team'] as const).filter((plan) =>
          paddlePriceForPlan(config.environment, plan),
        )
      : [];
  const plan = intent && planForPaddlePrice(intent.environment, intent.priceId);
  return {
    availablePlans,
    open:
      intent && plan
        ? {
            id: intent.id,
            plan,
            confirmationPending: intent.confirmationPending,
          }
        : null,
  };
}

async function lockOwner(
  transaction: DatabaseTransaction,
  actor: ActorContext,
) {
  await lockShopQuota(transaction, actor.shop.id);
  const [member] = await transaction
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(
      and(
        eq(shopMembers.shopId, actor.shop.id),
        eq(shopMembers.userId, actor.user.id),
      ),
    )
    .for('share');
  if (member?.role !== 'owner')
    throw forbidden('Only a shop owner can manage checkout');
}

function validateScope(
  billing: typeof shopBilling.$inferSelect | undefined,
  intent: CheckoutIntent | undefined,
  config: Config,
) {
  if (existingSubscription(billing))
    throw new AppError(
      409,
      'BILLING_SUBSCRIPTION_EXISTS',
      'This shop already has a subscription.',
    );
  if (
    (billing?.environment && billing.environment !== config.environment) ||
    (intent && intent.environment !== config.environment)
  ) {
    throw new AppError(
      409,
      'BILLING_ENVIRONMENT_MISMATCH',
      'Checkout is unavailable for this shop.',
    );
  }
}

function pending() {
  return { status: 'pending' as const };
}

export async function saveResolvedPurchase(
  database: Store,
  intent: CheckoutIntent,
  purchase: Purchase,
) {
  if (!validateCheckoutPurchase(purchase, intent))
    throw new Error('Paddle checkout did not match its binding');
  const [saved] = await database
    .update(paddleCheckoutIntents)
    .set({
      transactionId: purchase.id,
      ...(!['draft', 'ready', 'canceled'].includes(purchase.status)
        ? { confirmationPending: true }
        : {}),
      reconcileAt: new Date(),
      ...(purchase.status === 'canceled' ? { closedAt: new Date() } : {}),
    })
    .where(
      and(openById(intent.id), isNull(paddleCheckoutIntents.transactionId)),
    )
    .returning({ id: paddleCheckoutIntents.id });
  return Boolean(saved);
}

export async function recoverUnboundCheckout(
  database: Store,
  api: PaddleCheckoutApi,
  intent: CheckoutIntent,
) {
  if (!intent.createAttemptedAt) return undefined;
  const purchase = await api.recoverPurchase(intent, intent.createAttemptedAt);
  if (purchase && (await saveResolvedPurchase(database, intent, purchase)))
    return purchase;
  return undefined;
}

export class CheckoutService {
  private readonly database: Database;
  private readonly config: Config;

  constructor(database: Database, config: Config) {
    this.database = database;
    this.config = config;
  }

  private async createIntent(
    actor: ActorContext,
    initialCustomerId: string | null | undefined,
    priceId: string,
    billingEmail?: string,
  ): Promise<CheckoutIntent> {
    const { database, config } = this;
    let customerId = initialCustomerId ?? null;
    if (!customerId) {
      const email = billingEmail ?? actor.user.email;
      if (!email) {
        throw badRequest('Enter a billing email.');
      }
      customerId = await config.api.customerForShop(actor.shop.id, email);
    }
    return database.transaction(async (transaction) => {
      await lockOwner(transaction, actor);
      const { billing, intent: open } = await checkoutRows(
        transaction,
        actor.shop.id,
      );
      validateScope(billing, open, config);
      if (open) return open;
      if (billing?.customerId && billing.customerId !== customerId) {
        throw new AppError(
          409,
          'BILLING_CUSTOMER_CHANGED',
          'Refresh Plan & usage before starting checkout.',
        );
      }
      const [created] = await transaction
        .insert(paddleCheckoutIntents)
        .values({
          shopId: actor.shop.id,
          ownerId: actor.user.id,
          environment: config.environment,
          priceId,
          customerId,
        })
        .returning();
      if (!created) throw new Error('Checkout intent was not stored');
      return created;
    });
  }

  private async resolvePurchase(
    intent: CheckoutIntent,
    verifyOnly: boolean,
  ): Promise<Purchase | undefined> {
    const { database, config } = this;
    if (intent.transactionId) {
      return config.api.getPurchase(intent.transactionId);
    }
    if (intent.createAttemptedAt) {
      return recoverUnboundCheckout(database, config.api, intent);
    }
    if (verifyOnly) {
      return undefined;
    }
    const [reserved] = await database
      .update(paddleCheckoutIntents)
      .set({ createAttemptedAt: new Date() })
      .where(
        and(
          openById(intent.id),
          isNull(paddleCheckoutIntents.createAttemptedAt),
        ),
      )
      .returning();
    return reserved ? this.createOnce(reserved) : undefined;
  }

  async begin(
    actor: ActorContext,
    plan: PaidPlan,
    billingEmail?: string,
    verifyOnly = false,
  ) {
    if (actor.role !== 'owner')
      throw forbidden('Only a shop owner can start checkout');
    if (!checkoutPurchasesEnabled()) {
      throw new AppError(
        503,
        'BILLING_CHECKOUT_UNAVAILABLE',
        'Checkout is temporarily unavailable.',
      );
    }
    const { database, config } = this;
    const priceId = paddlePriceForPlan(config.environment, plan);
    if (!priceId)
      throw new AppError(
        503,
        'BILLING_CHECKOUT_UNAVAILABLE',
        'Checkout is temporarily unavailable.',
      );
    const initial = await database.transaction(async (transaction) => {
      await lockOwner(transaction, actor);
      const state = await checkoutRows(transaction, actor.shop.id);
      if (!verifyOnly) validateScope(state.billing, state.intent, config);
      return state;
    });
    let intent = initial.intent;
    if (!intent && verifyOnly) return { status: 'closed' as const };
    if (verifyOnly && intent?.environment !== config.environment)
      return pending();
    intent ??= await this.createIntent(
      actor,
      initial.billing?.customerId,
      priceId,
      billingEmail,
    );
    if (intent.priceId !== priceId) return { status: 'existing' as const };

    if (verifyOnly && !intent.confirmationPending) {
      await database
        .update(paddleCheckoutIntents)
        .set({ confirmationPending: true, reconcileAt: new Date() })
        .where(openById(intent.id));
    }
    const purchase = await this.resolvePurchase(intent, verifyOnly);
    if (!purchase) return pending();
    if (!validateCheckoutPurchase(purchase, intent))
      throw new Error('Paddle checkout did not match its binding');
    if (purchase.status === 'canceled') {
      await database
        .update(paddleCheckoutIntents)
        .set({ closedAt: new Date() })
        .where(openById(intent.id));
      return { status: 'closed' as const };
    }
    if (
      verifyOnly ||
      intent.confirmationPending ||
      !['draft', 'ready'].includes(purchase.status)
    ) {
      await database
        .update(paddleCheckoutIntents)
        .set({ confirmationPending: true, reconcileAt: new Date() })
        .where(openById(intent.id));
      return pending();
    }
    return {
      status: 'ready' as const,
      transactionId: purchase.id,
      environment: config.environment,
      clientToken: config.clientToken,
    };
  }

  private async createOnce(intent: CheckoutIntent) {
    try {
      const purchase = await this.config.api.createPurchase(intent);
      if (await saveResolvedPurchase(this.database, intent, purchase))
        return purchase;
    } catch (error) {
      if (
        error instanceof PaddleHttpError &&
        [400, 401, 403, 404, 422, 429].includes(error.status)
      ) {
        await this.database
          .update(paddleCheckoutIntents)
          .set({ createAttemptedAt: null })
          .where(
            and(
              openById(intent.id),
              isNull(paddleCheckoutIntents.transactionId),
            ),
          );
        throw new AppError(
          503,
          'BILLING_CHECKOUT_UNAVAILABLE',
          'Checkout is temporarily unavailable. Try again shortly.',
        );
      }
    }
    return undefined;
  }

  async cancel(actor: ActorContext, checkoutId: string) {
    if (actor.role !== 'owner')
      throw forbidden('Only a shop owner can cancel checkout');
    const { database, config } = this;
    const intent = await database.transaction(async (transaction) => {
      await lockOwner(transaction, actor);
      const { intent: open } = await checkoutRows(transaction, actor.shop.id);
      if (
        !open ||
        open.id !== checkoutId ||
        open.environment !== config.environment
      )
        return;
      if (!open.createAttemptedAt && !open.transactionId) {
        await transaction
          .update(paddleCheckoutIntents)
          .set({ closedAt: new Date() })
          .where(
            and(
              openById(open.id),
              isNull(paddleCheckoutIntents.createAttemptedAt),
              isNull(paddleCheckoutIntents.transactionId),
            ),
          );
      }
      return open;
    });
    if (!intent) return { status: 'closed' as const };
    const purchase = intent.transactionId
      ? await config.api.getPurchase(intent.transactionId)
      : await recoverUnboundCheckout(database, config.api, intent);
    if (!purchase) {
      const [open] = await database
        .select({ id: paddleCheckoutIntents.id })
        .from(paddleCheckoutIntents)
        .where(openById(intent.id));
      return open ? pending() : { status: 'closed' as const };
    }
    if (!validateCheckoutPurchase(purchase, intent))
      throw new Error('Paddle checkout did not match its binding');
    const ended = ['draft', 'ready'].includes(purchase.status)
      ? await config.api.cancelPurchase(purchase.id)
      : purchase;
    if (ended.status !== 'canceled') return pending();
    await database
      .update(paddleCheckoutIntents)
      .set({ closedAt: new Date() })
      .where(openById(intent.id));
    return { status: 'closed' as const };
  }
}
