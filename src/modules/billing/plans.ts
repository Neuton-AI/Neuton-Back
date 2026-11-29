export const plans = {
  free: { monthlyUsdCents: 0, recipeLimit: 5, monthlyReceiptLimit: 10 },
  solo: { monthlyUsdCents: 2699, recipeLimit: 10, monthlyReceiptLimit: 25 },
  team: { monthlyUsdCents: 8499, recipeLimit: 200, monthlyReceiptLimit: 100 },
} as const;

export type Plan = keyof typeof plans;
