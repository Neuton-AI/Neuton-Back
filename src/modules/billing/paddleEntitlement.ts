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

export function projectPaddlePlan(
  subscription: PaddleSubscription, previous: PaddlePayment | null, completed: PaddlePayment[], now: Date,
) {
  let payment = previous;
  for (const candidate of completed) {
    if (subscription.plan !== candidate.plan || candidate.period.startsAt > now
      || candidate.period.startsAt.getTime() !== subscription.period?.startsAt.getTime()) continue;
    if (!payment || candidate.period.startsAt > payment.period.startsAt) payment = candidate;
  }
  const paidUntil = payment?.period.endsAt;
  const accessUntil = paidUntil && subscription.cancellationAt && subscription.cancellationAt < paidUntil
    ? subscription.cancellationAt : paidUntil ?? null;
  const eligible = subscription.status === 'active' || subscription.status === 'past_due';
  const plan: Plan = eligible && payment && payment.period.startsAt <= now && accessUntil && now < accessUntil ? payment.plan : 'free';
  return { plan, payment, accessUntil: eligible ? accessUntil : null };
}
