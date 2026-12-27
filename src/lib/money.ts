export function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function money(value: number): string {
  return round(value, 2).toFixed(2);
}

export function unitCost(value: number): string {
  return round(value, 4).toFixed(4);
}

export function quantity(value: number): string {
  return round(value, 3).toFixed(3);
}

export function marginPercent(
  value: string | number | null | undefined,
): number {
  return round(toNumber(value), 2);
}
