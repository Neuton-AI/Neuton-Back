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
export type FailedRenewal = RenewalFailure & { plan: PaidPlan; period: BillingPeriod };
type RenewalRecovery = { recorded: RenewalFailure | null; failures: FailedRenewal[] };

export function renewalGraceDeadline(failedAt: Date) {
  return new Date(failedAt.getTime() + 7 * 24 * 60 * 60_000);
}

function firstRenewalFailure(subscription: PaddleSubscription, previous: PaddlePayment, recovery: RenewalRecovery, now: Date) {
  let first = recovery.recorded;
  if (subscription.status !== 'past_due') return first;
  const paidThrough = previous.period.endsAt;
  for (const failure of recovery.failures) {
    if (failure.plan !== subscription.plan || failure.period.startsAt < paidThrough || failure.failedAt > now
      || (failure.period.startsAt > now && +failure.period.startsAt !== +paidThrough)) {
      continue;
    }
    if (!first || failure.failedAt < first.failedAt) first = { id: failure.id, failedAt: failure.failedAt };
  }
  return first;
}

export function projectPaddlePlan(
  subscription: PaddleSubscription, previous: PaddlePayment | null, completed: PaddlePayment[], now: Date, recovery?: RenewalRecovery,
) {
  let payment = previous;
  for (const candidate of completed) {
    if (subscription.plan !== candidate.plan || candidate.period.startsAt > now
      || candidate.period.startsAt.getTime() !== subscription.period?.startsAt.getTime()) continue;
    if (!payment || candidate.period.startsAt > payment.period.startsAt) payment = candidate;
  }
  const eligible = subscription.status === 'active' || subscription.status === 'past_due';
  const canceled = subscription.cancellationAt && subscription.cancellationAt <= now;
  const renewalFailure = eligible && !canceled && previous && payment?.id === previous.id && recovery
    ? firstRenewalFailure(subscription, previous, recovery, now) : null;
  let coverageEndsAt = payment?.period.endsAt ?? null;
  if (renewalFailure && coverageEndsAt) {
    const deadline = renewalGraceDeadline(renewalFailure.failedAt);
    if (deadline > coverageEndsAt) coverageEndsAt = deadline;
  }
  const accessUntil = coverageEndsAt && subscription.cancellationAt && subscription.cancellationAt < coverageEndsAt
    ? subscription.cancellationAt : coverageEndsAt;
  const plan: Plan = eligible && payment && payment.period.startsAt <= now && accessUntil && now < accessUntil ? payment.plan : 'free';
  return { plan, payment, accessUntil: eligible ? accessUntil : null, renewalFailure };
}
