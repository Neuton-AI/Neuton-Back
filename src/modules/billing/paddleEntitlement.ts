import type { Plan } from './plans.js';

type PaidPlan = Exclude<Plan, 'free'>;
export type BillingPeriod = { startsAt: Date; endsAt: Date };
export type PaddleSubscription = {
  id: string;
  customerId: string;
  status: 'active' | 'past_due' | 'canceled' | 'paused' | 'trialing';
  plan: PaidPlan | undefined;
  priceId?: string;
  downgradeReference?: unknown;
  nextBilledAt?: Date | null;
  period: BillingPeriod | null;
  cancellationAt: Date | null;
};
export type PaddlePayment = {
  id: string;
  plan: PaidPlan;
  period: BillingPeriod;
};
type RenewalFailure = { id: string; failedAt: Date };
export type FailedRenewal = RenewalFailure & {
  plan: PaidPlan;
  period: BillingPeriod;
};
type RenewalRecovery = {
  recorded: RenewalFailure | null;
  failures: FailedRenewal[];
};
export type PaddleAdjustment = {
  transactionId: string;
  action:
    | 'credit'
    | 'refund'
    | 'chargeback'
    | 'chargeback_reverse'
    | 'chargeback_warning'
    | 'chargeback_warning_reverse'
    | 'credit_reverse';
  type: 'full' | 'partial' | null;
  status: 'pending_approval' | 'approved' | 'rejected' | 'reversed';
};
const entitlementEndingActions = new Set(['refund', 'chargeback']);

export function revokedPaymentIds(adjustments: readonly PaddleAdjustment[]) {
  const ids = new Set<string>();
  for (const adjustment of adjustments) {
    if (adjustment.status !== 'approved' || adjustment.type !== 'full')
      continue;
    if (!entitlementEndingActions.has(adjustment.action)) continue;
    ids.add(adjustment.transactionId);
  }
  return ids;
}

function periodCovers(payment: PaddlePayment, now: Date) {
  return payment.period.startsAt <= now && now < payment.period.endsAt;
}

export function refundCancellationMode(
  subscription: PaddleSubscription,
  previous: PaddlePayment | null,
  completed: readonly PaddlePayment[],
  revoked: ReadonlySet<string>,
  now: Date,
) {
  if (subscription.status === 'canceled' || revoked.size === 0) return null;
  const before = projectPaddlePlan(subscription, previous, [...completed], now);
  if (!before.payment || !revoked.has(before.payment.id)) return null;
  const adjustments: PaddleAdjustment[] = [...revoked].map((transactionId) => ({
    transactionId,
    action: 'refund',
    type: 'full',
    status: 'approved',
  }));
  const after = projectPaddlePlan(
    subscription,
    previous,
    [...completed],
    now,
    undefined,
    adjustments,
  );
  if (after.payment && periodCovers(after.payment, now)) {
    if (subscription.cancellationAt) return null;
    return 'next_billing_period' as const;
  }
  const known = previous ? [previous, ...completed] : completed;
  for (const payment of known) {
    if (!revoked.has(payment.id) && payment.period.endsAt > now) return null;
  }
  return 'immediately' as const;
}

export function renewalGraceDeadline(failedAt: Date) {
  return new Date(failedAt.getTime() + 7 * 24 * 60 * 60_000);
}

function firstRenewalFailure(
  subscription: PaddleSubscription,
  previous: PaddlePayment,
  recovery: RenewalRecovery,
  now: Date,
) {
  let first = recovery.recorded;
  if (subscription.status !== 'past_due') return first;
  const paidThrough = previous.period.endsAt;
  for (const failure of recovery.failures) {
    if (
      failure.plan !== subscription.plan ||
      failure.period.startsAt < paidThrough ||
      failure.failedAt > now ||
      (failure.period.startsAt > now &&
        +failure.period.startsAt !== +paidThrough)
    ) {
      continue;
    }
    if (!first || failure.failedAt < first.failedAt)
      first = { id: failure.id, failedAt: failure.failedAt };
  }
  return first;
}

function selectEntitlementPayment(
  subscription: PaddleSubscription,
  previous: PaddlePayment | null,
  completed: readonly PaddlePayment[],
  revoked: ReadonlySet<string>,
  now: Date,
): PaddlePayment | null {
  let payment = previous && !revoked.has(previous.id) ? previous : null;
  for (const candidate of completed) {
    if (revoked.has(candidate.id)) continue;
    if (
      subscription.plan !== candidate.plan ||
      candidate.period.startsAt > now ||
      candidate.period.startsAt.getTime() !==
        subscription.period?.startsAt.getTime()
    ) {
      continue;
    }
    if (!payment || candidate.period.startsAt > payment.period.startsAt) {
      payment = candidate;
    }
  }
  if (payment) return payment;

  const known = previous ? [previous, ...completed] : completed;
  const currentRevoked = known.some(
    (candidate) => revoked.has(candidate.id) && periodCovers(candidate, now),
  );
  if (!currentRevoked) return null;
  for (const candidate of known) {
    if (revoked.has(candidate.id) || !periodCovers(candidate, now)) continue;
    if (!payment || candidate.period.startsAt > payment.period.startsAt) {
      payment = candidate;
    }
  }
  return payment;
}

export function projectPaddlePlan(
  subscription: PaddleSubscription,
  previous: PaddlePayment | null,
  completed: PaddlePayment[],
  now: Date,
  recovery?: RenewalRecovery,
  adjustments: readonly PaddleAdjustment[] = [],
) {
  const payment = selectEntitlementPayment(
    subscription,
    previous,
    completed,
    revokedPaymentIds(adjustments),
    now,
  );
  const eligible =
    subscription.status === 'active' || subscription.status === 'past_due';
  const canceled =
    subscription.cancellationAt && subscription.cancellationAt <= now;
  const renewalFailure =
    eligible && !canceled && previous && payment?.id === previous.id && recovery
      ? firstRenewalFailure(subscription, previous, recovery, now)
      : null;
  let coverageEndsAt = payment?.period.endsAt ?? null;
  if (renewalFailure && coverageEndsAt) {
    const deadline = renewalGraceDeadline(renewalFailure.failedAt);
    if (deadline > coverageEndsAt) coverageEndsAt = deadline;
  }
  const accessUntil =
    coverageEndsAt &&
    subscription.cancellationAt &&
    subscription.cancellationAt < coverageEndsAt
      ? subscription.cancellationAt
      : coverageEndsAt;
  const plan: Plan =
    eligible &&
    payment &&
    payment.period.startsAt <= now &&
    accessUntil &&
    now < accessUntil
      ? payment.plan
      : 'free';
  return {
    plan,
    payment,
    accessUntil: eligible ? accessUntil : null,
    renewalFailure,
  };
}
