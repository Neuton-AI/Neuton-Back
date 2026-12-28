import { and, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleCheckoutIntents, shopBilling } from '../../db/schema/billing.js';
import { recoverUnboundCheckout } from './checkout.js';
import type { PaddleCheckoutApi } from './paddleCheckoutApi.js';
import { claimPaddleEvent, settlePaddleEvent } from './paddleInbox.js';
import {
  nextPaddleRead,
  type Projection,
  prepareCheckout,
  prepareSubscription,
} from './paddleProjection.js';
import {
  type PaddleEnvironment,
  type PaddleReader,
  paddleSubscriptionId,
  paddleTransactionId,
} from './paddleReader.js';

type Event = NonNullable<Awaited<ReturnType<typeof claimPaddleEvent>>>;
type Report = (
  context: {
    environment: PaddleEnvironment;
    operation: string;
    attempts?: number;
  },
  error: unknown,
) => void;
const subscriptionTransactionEvents = [
  'transaction.completed',
  'transaction.canceled',
  'transaction.payment_failed',
  'transaction.past_due',
];

export class PaddleBillingWorker {
  private readonly db: Database;
  private readonly environment: PaddleEnvironment;
  private readonly reader: PaddleReader;
  private readonly report: Report;
  private readonly clock: () => Date;
  private readonly checkoutApi: PaddleCheckoutApi | undefined;

  constructor(
    db: Database,
    environment: PaddleEnvironment,
    reader: PaddleReader,
    report: Report,
    clock = () => new Date(),
    checkoutApi?: PaddleCheckoutApi,
  ) {
    this.db = db;
    this.environment = environment;
    this.reader = reader;
    this.report = report;
    this.clock = clock;
    this.checkoutApi = checkoutApi;
  }

  private async prepareEvent(event: Event): Promise<Projection | undefined> {
    const { eventType, payload, environment } = event;
    const transactionId = paddleTransactionId.safeParse(
      eventType === 'subscription.created'
        ? payload.transaction_id
        : payload.id,
    );
    if (
      transactionId.success &&
      [
        'transaction.completed',
        'transaction.canceled',
        'subscription.created',
      ].includes(eventType)
    ) {
      const [intent] = await this.db
        .select()
        .from(paddleCheckoutIntents)
        .where(
          and(
            eq(paddleCheckoutIntents.environment, environment),
            eq(paddleCheckoutIntents.transactionId, transactionId.data),
            isNull(paddleCheckoutIntents.closedAt),
          ),
        );
      if (intent) return prepareCheckout(this.db, this.reader, intent);
    }
    if (
      eventType === 'adjustment.created' ||
      eventType === 'adjustment.updated'
    ) {
      const adjustmentSubscription = paddleSubscriptionId.safeParse(
        payload.subscription_id,
      );
      if (!adjustmentSubscription.success) return;
      const [adjustmentBilling] = await this.db
        .select()
        .from(shopBilling)
        .where(
          and(
            eq(shopBilling.environment, environment),
            eq(shopBilling.subscriptionId, adjustmentSubscription.data),
          ),
        );
      if (!adjustmentBilling) return;
      return prepareSubscription(
        this.db,
        this.reader,
        adjustmentBilling,
        this.clock(),
      );
    }
    const subscriptionId = paddleSubscriptionId.safeParse(
      eventType.startsWith('subscription.')
        ? payload.id
        : payload.subscription_id,
    );
    if (
      !subscriptionId.success ||
      (!eventType.startsWith('subscription.') &&
        !subscriptionTransactionEvents.includes(eventType))
    )
      return;
    const [billing] = await this.db
      .select()
      .from(shopBilling)
      .where(
        and(
          eq(shopBilling.environment, environment),
          eq(shopBilling.subscriptionId, subscriptionId.data),
        ),
      );
    if (billing)
      return prepareSubscription(this.db, this.reader, billing, this.clock());
    return undefined;
  }

  async processEvent() {
    const event = await claimPaddleEvent(
      this.db,
      this.environment,
      this.clock(),
    );
    if (!event) return false;
    try {
      const apply = await this.prepareEvent(event);
      const outcomeState = { applied: false };
      await this.db.transaction(async (transaction) => {
        const now = this.clock();
        const outcome = apply?.cancelPending ? 'retry' : 'processed';
        if (await settlePaddleEvent(transaction, event, now, outcome)) {
          await apply?.(transaction, now);
          outcomeState.applied = true;
        }
      });
      if (outcomeState.applied && apply?.cancelPending)
        throw new Error('Paddle refund cancellation was not confirmed');
    } catch (error) {
      this.report(
        {
          environment: this.environment,
          operation: 'event',
          attempts: event.attempts,
        },
        error,
      );
      await settlePaddleEvent(this.db, event, this.clock(), 'retry');
    }
    return true;
  }

  async reconcileDue() {
    const now = this.clock();
    const dueCheckouts = and(
      eq(paddleCheckoutIntents.environment, this.environment),
      isNull(paddleCheckoutIntents.closedAt),
      lte(paddleCheckoutIntents.reconcileAt, now),
      this.checkoutApi
        ? or(
            isNotNull(paddleCheckoutIntents.transactionId),
            isNotNull(paddleCheckoutIntents.createAttemptedAt),
          )
        : isNotNull(paddleCheckoutIntents.transactionId),
    );
    const dueSubscriptions = and(
      eq(shopBilling.environment, this.environment),
      lte(shopBilling.reconcileAt, now),
    );
    const [checkouts, subscriptions] = await Promise.all([
      this.db
        .select({ id: paddleCheckoutIntents.id })
        .from(paddleCheckoutIntents)
        .where(dueCheckouts)
        .orderBy(paddleCheckoutIntents.reconcileAt)
        .limit(3),
      this.db
        .select({ shopId: shopBilling.shopId })
        .from(shopBilling)
        .where(dueSubscriptions)
        .orderBy(shopBilling.reconcileAt)
        .limit(3),
    ]);
    for (const { id } of checkouts) {
      const [claimed] = await this.db
        .update(paddleCheckoutIntents)
        .set({
          reconcileAt: sql`CASE WHEN ${paddleCheckoutIntents.confirmationPending} THEN
          ${new Date(now.getTime() + 15_000).toISOString()}::timestamptz
          ELSE ${nextPaddleRead(now).toISOString()}::timestamptz END`,
        })
        .where(and(dueCheckouts, eq(paddleCheckoutIntents.id, id)))
        .returning();
      if (claimed)
        await this.reconcile('checkout', async () => {
          if (claimed.transactionId)
            return prepareCheckout(this.db, this.reader, claimed);
          if (!this.checkoutApi) return undefined;
          const purchase = await recoverUnboundCheckout(
            this.db,
            this.checkoutApi,
            claimed,
          );
          if (purchase && purchase.status !== 'canceled') {
            return prepareCheckout(this.db, this.reader, {
              ...claimed,
              transactionId: purchase.id,
            });
          }
          return undefined;
        });
    }
    for (const { shopId } of subscriptions) {
      const [claimed] = await this.db
        .update(shopBilling)
        .set({ reconcileAt: nextPaddleRead(now) })
        .where(and(dueSubscriptions, eq(shopBilling.shopId, shopId)))
        .returning();
      if (claimed)
        await this.reconcile('subscription', () =>
          prepareSubscription(this.db, this.reader, claimed, this.clock()),
        );
    }
  }

  private async reconcile(
    operation: string,
    prepare: () => Promise<Projection | undefined>,
  ) {
    try {
      const apply = await prepare();
      if (apply)
        await this.db.transaction((transaction) =>
          apply(transaction, this.clock()),
        );
      if (apply?.cancelPending)
        throw new Error('Paddle refund cancellation was not confirmed');
    } catch (error) {
      this.report({ environment: this.environment, operation }, error);
    }
  }
}
