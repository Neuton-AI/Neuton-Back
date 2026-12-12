import { and, eq, sql } from 'drizzle-orm';
import { ingredientConversionDiscrepancies, ingredientConversions } from '../db/schema/index.js';
import type { DatabaseTransaction } from '../db/types.js';
import { env } from '../env.js';
import { applyConversionFactor, calculateDiscrepancyPct } from './recipeIngredientConversion.js';
import type {
  EstimateEvaluation,
  IngredientConversionKey,
} from './recipeIngredientConversion.js';

const factors = ingredientConversions;
const active = sql`${factors.status} = 'active'`;
const keyColumns = [
  factors.countryCode, factors.canonicalIngredient, factors.preparation,
  factors.fromUnit, factors.toUnit, factors.measurementConvention,
];
const factorFields = {
  id: factors.id,
  factor: factors.factor,
  source: factors.source,
};
type FactorRecord = Pick<typeof factors.$inferSelect, 'id' | 'factor' | 'source'>;
type Discrepancy = Omit<typeof ingredientConversionDiscrepancies.$inferSelect, 'id' | 'observedAt'>;

function readActiveFactor(tx: DatabaseTransaction, key: IngredientConversionKey) {
  return tx.select(factorFields).from(factors).where(and(
    eq(factors.countryCode, key.countryCode),
    eq(factors.canonicalIngredient, key.canonicalIngredient),
    eq(factors.preparation, key.preparation),
    eq(factors.fromUnit, key.fromUnit),
    eq(factors.toUnit, key.toUnit),
    eq(factors.measurementConvention, key.measurementConvention),
    active,
  )).for('no key update');
}

async function compareEstimate(
  tx: DatabaseTransaction,
  key: IngredientConversionKey,
  saved: FactorRecord,
  freshFactor: number,
  freshModelVersion: string | null,
): Promise<Discrepancy | null> {
  const cachedFactor = Number(saved.factor);
  const differencePct = calculateDiscrepancyPct(cachedFactor, freshFactor);
  if (differencePct === null) return null;
  const tolerancePct = env.RECIPE_CONVERSION_DISCREPANCY_PCT;
  // Account for rounding of the cached numeric(24, 12) value at the inclusive boundary.
  const storageErrorPct = (100 + tolerancePct) * 0.5e-12 / cachedFactor;
  if (differencePct - tolerancePct <= storageErrorPct) {
    await tx.update(factors)
      .set({ confirmationCount: sql`${factors.confirmationCount} + 1` })
      .where(eq(factors.id, saved.id));
    return null;
  }
  const discrepancy = {
    factorId: saved.id,
    cachedFactor: saved.factor,
    freshFactor: freshFactor.toFixed(12),
    fromUnit: key.fromUnit,
    toUnit: key.toUnit,
    differencePct: differencePct.toFixed(4),
    tolerancePct: tolerancePct.toFixed(4),
    freshModelVersion,
  };
  await tx.update(factors)
    .set({ discrepancyCount: sql`${factors.discrepancyCount} + 1` })
    .where(eq(factors.id, saved.id));
  await tx.insert(ingredientConversionDiscrepancies).values(discrepancy);
  return discrepancy;
}

/** Resolve one scan line in its recipe-save transaction. The caller consumes each line once. */
export async function resolveCachedConversion(
  tx: DatabaseTransaction,
  key: IngredientConversionKey,
  sourceBaseAmount: number,
  fresh: EstimateEvaluation,
  modelVersion: string | null,
) {
  let [saved] = await readActiveFactor(tx, key);
  if (!saved) {
    if (!fresh.eligible) return { outcome: 'miss' as const, conversion: null };
    const factor = fresh.estimate.factor.toFixed(12);
    const amount = applyConversionFactor(sourceBaseAmount, Number(factor));
    if (amount === null) return { outcome: 'miss' as const, conversion: null };
    const [inserted] = await tx.insert(factors)
      .values({ ...key, factor, source: 'gemini', modelVersion })
      .onConflictDoNothing({ target: keyColumns, where: active })
      .returning(factorFields);
    if (inserted) {
      return {
        outcome: 'miss' as const,
        conversion: {
          baseUnitAmount: amount,
          conversionFactorId: inserted.id,
          appliedConversionFactor: inserted.factor,
          conversionSource: inserted.source,
          conversionMode: 'fresh_estimate' as const,
        },
      };
    }
    // Under READ COMMITTED this new statement sees the concurrent insert's committed row.
    [saved] = await readActiveFactor(tx, key);
    if (!saved) throw new Error('Active conversion changed during recipe save');
  }

  const discrepancy = fresh.eligible
    ? await compareEstimate(tx, key, saved, fresh.estimate.factor, modelVersion)
    : null;
  const amount = applyConversionFactor(sourceBaseAmount, Number(saved.factor));
  const conversion = amount === null ? null : {
    baseUnitAmount: amount,
    conversionFactorId: saved.id,
    appliedConversionFactor: saved.factor,
    conversionSource: saved.source,
    conversionMode: 'cache_hit' as const,
  };
  return { outcome: 'hit' as const, conversion, discrepancy };
}
