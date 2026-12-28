import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import {
  ingredientConversionDiscrepancies,
  ingredientConversions,
} from '../src/db/schema/index.js';
import { resolveCachedConversion } from '../src/lib/recipeConversionCache.js';
import type {
  EstimateEvaluation,
  IngredientConversionKey,
} from '../src/lib/recipeIngredientConversion.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const sourceAmount = 473.176;
const noEstimate = { eligible: false, reason: 'missing_estimate' } as const;

function newKey(): IngredientConversionKey {
  return {
    countryCode: 'IL',
    canonicalIngredient: `all_purpose_flour_${randomUUID()}`,
    preparation: 'standard',
    fromUnit: 'ml',
    toUnit: 'g',
    measurementConvention: 'us_customary_ml',
  };
}

function fresh(targetAmount: number): EstimateEvaluation {
  return {
    eligible: true,
    estimate: {
      targetAmount,
      roundedBaseUnitAmount: targetAmount,
      factor: targetAmount / sourceAmount,
    },
  };
}

test('conversion cache matches exact active keys and retains the first model and factor', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const key = newKey();
  await db.transaction(async (tx) => {
    const first = await resolveCachedConversion(
      tx,
      key,
      sourceAmount,
      fresh(240),
      'original-model',
    );
    assert.equal(first.outcome, 'miss');
    assert.equal(first.conversion?.conversionMode, 'fresh_estimate');
    assert.equal(first.conversion.baseUnitAmount, 240);
    const id = first.conversion.conversionFactorId;

    for (const different of [
      { countryCode: 'US' },
      { preparation: 'sifted' },
      { canonicalIngredient: 'whole_wheat_flour' },
      { fromUnit: 'g', toUnit: 'ml' } as const,
      { measurementConvention: 'metric_cup' },
    ]) {
      const miss = await resolveCachedConversion(
        tx,
        { ...key, ...different },
        sourceAmount,
        noEstimate,
        null,
      );
      assert.deepEqual(miss, { outcome: 'miss', conversion: null });
    }

    const boundary = await resolveCachedConversion(
      tx,
      key,
      sourceAmount,
      fresh(276),
      'later-model',
    );
    assert.equal(boundary.outcome, 'hit');
    assert.equal(boundary.discrepancy, null);

    const reuse = await resolveCachedConversion(
      tx,
      key,
      sourceAmount,
      fresh(400),
      'later-model',
    );
    assert.equal(reuse.outcome, 'hit');
    assert.ok(reuse.conversion);
    assert.equal(reuse.conversion.baseUnitAmount, 240);
    assert.equal(reuse.conversion.conversionMode, 'cache_hit');
    assert.deepEqual(reuse.discrepancy, {
      factorId: id,
      cachedFactor: '0.507210847549',
      freshFactor: '0.845351412582',
      fromUnit: 'ml',
      toUnit: 'g',
      differencePct: '66.6667',
      tolerancePct: '15.0000',
      freshModelVersion: 'later-model',
    });
    const [saved] = await tx
      .select()
      .from(ingredientConversions)
      .where(eq(ingredientConversions.id, id));
    assert.ok(saved);
    assert.equal(saved.modelVersion, 'original-model');
    assert.equal(saved.confirmationCount, 1);
    assert.equal(saved.discrepancyCount, 1);

    await tx
      .update(ingredientConversions)
      .set({ status: 'invalidated' })
      .where(eq(ingredientConversions.id, id));
    const replacement = await resolveCachedConversion(
      tx,
      key,
      sourceAmount,
      fresh(400),
      'later-model',
    );
    assert.equal(replacement.outcome, 'miss');
    assert.notEqual(replacement.conversion?.conversionFactorId, id);
    const history = await tx
      .select()
      .from(ingredientConversionDiscrepancies)
      .where(eq(ingredientConversionDiscrepancies.factorId, id));
    assert.equal(history.length, 1);
    assert.equal(history[0]?.freshModelVersion, 'later-model');
  });
});

test('concurrent conversion writers converge on one row and count the losing line once', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const key = newKey();
  const outcomes = await Promise.all(
    [240, 400].map((grams) =>
      db.transaction((tx) =>
        resolveCachedConversion(
          tx,
          key,
          sourceAmount,
          fresh(grams),
          `model-${grams}`,
        ),
      ),
    ),
  );
  assert.deepEqual(outcomes.map(({ outcome }) => outcome).sort(), [
    'hit',
    'miss',
  ]);
  const first = outcomes.find(({ outcome }) => outcome === 'miss');
  const second = outcomes.find(({ outcome }) => outcome === 'hit');
  assert.ok(first?.conversion);
  assert.ok(second?.conversion);
  assert.equal(
    second.conversion.conversionFactorId,
    first.conversion.conversionFactorId,
  );
  assert.equal(
    second.conversion.baseUnitAmount,
    first.conversion.baseUnitAmount,
  );
  const rows = await db
    .select()
    .from(ingredientConversions)
    .where(
      eq(ingredientConversions.canonicalIngredient, key.canonicalIngredient),
    );
  assert.equal(rows.length, 1);
  assert.equal(
    rows[0]?.modelVersion,
    `model-${first.conversion.baseUnitAmount}`,
  );
  assert.equal(rows.at(0)?.discrepancyCount, 1);
  const history = await db
    .select()
    .from(ingredientConversionDiscrepancies)
    .where(
      eq(
        ingredientConversionDiscrepancies.factorId,
        first.conversion.conversionFactorId,
      ),
    );
  assert.equal(history.length, 1);
  assert.notEqual(history[0]?.freshModelVersion, rows.at(0)?.modelVersion);
});
