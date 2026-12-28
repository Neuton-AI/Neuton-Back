import { env } from '../../env.js';
import type { Plan } from './plans.js';

const paddlePrices = {
  sandbox: {
    solo: env.PADDLE_SANDBOX_SOLO_PRICE_ID,
    team: env.PADDLE_SANDBOX_TEAM_PRICE_ID,
  },
  live: {
    solo: env.PADDLE_LIVE_SOLO_PRICE_ID,
    team: env.PADDLE_LIVE_TEAM_PRICE_ID,
  },
};

type PaddleEnvironment = keyof typeof paddlePrices;

export function paddlePriceForPlan(environment: PaddleEnvironment, plan: Plan) {
  return plan === 'free' ? undefined : paddlePrices[environment][plan];
}

export function planForPaddlePrice(
  environment: PaddleEnvironment,
  priceId: unknown,
): Exclude<Plan, 'free'> | undefined {
  if (typeof priceId !== 'string') return undefined;
  const prices = paddlePrices[environment];
  if (priceId === prices.solo) return 'solo';
  if (priceId === prices.team) return 'team';
  return undefined;
}
