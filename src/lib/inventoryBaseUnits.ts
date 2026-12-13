import { badRequest } from './errors.js';

const UNITS: Record<string, { dimension: string; factor: number }> = {
  g: { dimension: 'mass', factor: 1 },
  kg: { dimension: 'mass', factor: 1000 },
  ml: { dimension: 'volume', factor: 1 },
  l: { dimension: 'volume', factor: 1000 },
  each: { dimension: 'count', factor: 1 },
  unit: { dimension: 'count', factor: 1 },
};

function unitRatio(from: string, to: string): number | null {
  if (from === to) return 1;
  const source = UNITS[from];
  const target = UNITS[to];
  if (!source || !target || source.dimension !== target.dimension) return null;
  return source.factor / target.factor;
}

/** Retain existing stock when a reviewer changes between compatible base units. */
export function convertInventoryAmount(amount: number, from: string, to: string): number {
  if (amount === 0) return amount;
  const ratio = unitRatio(from, to);
  if (ratio === null) {
    throw badRequest(`Cannot convert inventory from ${from} to ${to}`);
  }
  return amount * ratio;
}

export function baseUnitsPerStockUnit(
  unit: string, baseUnit: string, currentQuantity: number, totalBaseAmount: number,
): number | null {
  const ratio = unitRatio(unit, baseUnit);
  if (ratio !== null) return ratio;
  // Receipts accumulate the measured contents of packaged stock as a total.
  if ((unit === 'unit' || unit === 'pack') && currentQuantity > 0 && totalBaseAmount > 0) {
    return totalBaseAmount / currentQuantity;
  }
  return null;
}

/** Unweighted SMA; keep purchase samples so the oldest can leave the window. */
export function addBaseUnitCostSample(samples: number[], cost: number): number {
  samples.unshift(cost);
  samples.splice(20);
  return samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
}
