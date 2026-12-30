import { and, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleCheckoutIntents, shopBilling } from '../../db/schema/billing.js';
import { getSafeErrorDiagnostics } from '../../lib/logger/diagnostics.js';
import { workerLogger } from '../../lib/logger/index.js';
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

  private async prepareEvent(
    event: Event,
    correlation: { checkoutId?: string; shopId?: string },
  ): Promise<Projection | undefined> {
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
      if (intent) {
        correlation.checkoutId = intent.id;
        correlation.shopId = intent.shopId;
        return prepareCheckout(this.db, this.reader, intent);
      }
    }
    if (
      eventType === 'adjustment.created' ||
      eventType === 'adjustment.updated'
    ) {
      const adjustmentSubscription = paddleSubscriptionId.safeParse(
        payload.subscription_id,
      );
      if (!adjustmentSubscription.success) return undefined;
      const [adjustmentBilling] = await this.db
        .select()
        .from(shopBilling)
        .where(
          and(
            eq(shopBilling.environment, environment),
            eq(shopBilling.subscriptionId, adjustmentSubscription.data),
          ),
        );
      if (!adjustmentBilling) return undefined;
      correlation.shopId = adjustmentBilling.shopId;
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
      return undefined;
    const [billing] = await this.db
      .select()
      .from(shopBilling)
      .where(
        and(
          eq(shopBilling.environment, environment),
          eq(shopBilling.subscriptionId, subscriptionId.data),
        ),
      );
    if (billing) {
      correlation.shopId = billing.shopId;
      return prepareSubscription(this.db, this.reader, billing, this.clock());
    }
    return undefined;
  }

  async processEvent() {
    const claimStarted = performance.now();
    const event = await claimPaddleEvent(
      this.db,
      this.environment,
      this.clock(),
    );
    if (!event) return false;
    workerLogger.event(
      {
        event: 'billing_event_processed',
        timestamp: new Date().toISOString(),
        level: 'info',
        operation: 'billing.webhook',
        billingMode: this.environment,
        stage: 'claim',
        outcome: 'claimed',
        reason: 'none',
        durationMs: Math.max(0, performance.now() - claimStarted),
      },
      { billingEventId: event.eventId },
    );
    const applyStarted = performance.now();
    const correlation: {
      billingEventId: string;
      checkoutId?: string;
      shopId?: string;
    } = { billingEventId: event.eventId };
    try {
      const apply = await this.prepareEvent(event, correlation);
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
      workerLogger.event(
        {
          event: 'billing_event_processed',
          timestamp: new Date().toISOString(),
          level: 'info',
          operation: 'billing.webhook',
          billingMode: this.environment,
          stage: 'application',
          outcome: outcomeState.applied && apply ? 'applied' : 'skipped',
          reason: outcomeState.applied
            ? apply
              ? 'none'
              : 'no_work'
            : 'stale_attempt',
          durationMs: Math.max(0, performance.now() - applyStarted),
        },
        correlation,
      );
    } catch (error) {
      this.report(
        {
          environment: this.environment,
          operation: 'event',
          attempts: event.attempts,
        },
        error,
      );
      const retried = await settlePaddleEvent(
        this.db,
        event,
        this.clock(),
        'retry',
      );
      workerLogger.event(
        {
          event: 'billing_event_processed',
          timestamp: new Date().toISOString(),
          level: retried ? 'warn' : 'error',
          operation: 'billing.webhook',
          billingMode: this.environment,
          stage: 'application',
          outcome: retried ? 'retry_scheduled' : 'failed',
          reason: 'unexpected_error',
          durationMs: Math.max(0, performance.now() - applyStarted),
          ...getSafeErrorDiagnostics(error, { operation: 'billing.webhook' }),
        },
        correlation,
      );
    }
    return true;
  }

  async reconcileDue(): Promise<{
    processedCount: number;
    failedCount: number;
  }> {
    const now = this.clock();
    let processedCount = 0;
    let failedCount = 0;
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
      if (claimed) {
        const result = await this.reconcile(
          'checkout',
          async () => {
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
          },
          {
            checkoutId: claimed.id,
            shopId: claimed.shopId,
            recovery: !claimed.transactionId,
          },
        );
        if (result === 'processed') processedCount += 1;
        else if (result === 'failed') failedCount += 1;
      }
    }
    for (const { shopId } of subscriptions) {
      const [claimed] = await this.db
        .update(shopBilling)
        .set({ reconcileAt: nextPaddleRead(now) })
        .where(and(dueSubscriptions, eq(shopBilling.shopId, shopId)))
        .returning();
      if (claimed) {
        const result = await this.reconcile(
          'subscription',
          () =>
            prepareSubscription(this.db, this.reader, claimed, this.clock()),
          { shopId: claimed.shopId },
        );
        if (result === 'processed') processedCount += 1;
        else if (result === 'failed') failedCount += 1;
      }
    }
    return { processedCount, failedCount };
  }

  private async reconcile(
    operation: string,
    prepare: () => Promise<Projection | undefined>,
    meta: { checkoutId?: string; shopId?: string; recovery?: boolean },
  ): Promise<'processed' | 'skipped' | 'failed'> {
    const startedAt = performance.now();
    const stage = meta.recovery ? 'recovery' : 'reconciliation';
    const correlation = {
      checkoutId: meta.checkoutId,
      shopId: meta.shopId,
    };
    try {
      const apply = await prepare();
      if (apply)
        await this.db.transaction((transaction) =>
          apply(transaction, this.clock()),
        );
      if (apply?.cancelPending)
        throw new Error('Paddle refund cancellation was not confirmed');
      workerLogger.event(
        {
          event: 'billing_event_processed',
          timestamp: new Date().toISOString(),
          level: 'info',
          operation: 'billing.reconcile',
          billingMode: this.environment,
          stage,
          outcome: apply
            ? meta.recovery
              ? 'recovered'
              : 'reconciled'
            : 'skipped',
          reason: apply ? 'none' : 'no_work',
          durationMs: Math.max(0, performance.now() - startedAt),
        },
        correlation,
      );
      return apply ? 'processed' : 'skipped';
    } catch (error) {
      this.report({ environment: this.environment, operation }, error);
      workerLogger.event(
        {
          event: 'billing_event_processed',
          timestamp: new Date().toISOString(),
          level: 'error',
          operation: 'billing.reconcile',
          billingMode: this.environment,
          stage,
          outcome: 'failed',
          reason: 'unexpected_error',
          durationMs: Math.max(0, performance.now() - startedAt),
          ...getSafeErrorDiagnostics(error, { operation: 'billing.reconcile' }),
        },
        correlation,
      );
      return 'failed';
    }
  }
}
