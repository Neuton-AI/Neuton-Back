import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyConversionFactor,
  calculateDiscrepancyPct,
  computeConversionFactor,
  evaluateProductMatch,
  isGenericCanonicalIngredient,
  MEASUREMENT_CONVENTION,
  normalizeCountryCode,
  resolveIngredientConversionPlan,
  roundBaseUnitAmount,
} from '../src/lib/recipeIngredientConversion.js';
import { VOLUME_UNIT_ML } from '../src/lib/supermarket/conversion.js';
import { requireTestValue } from './support/requireTestValue.js';

test('factor math: 240 / 473.176 g/ml applied to 1 cup, 1 tbsp, and 1 tsp yields 120.000, 7.500, and 2.500 g', () => {
  const twoCupsMl = 2 * VOLUME_UNIT_ML.cup;
  assert.equal(twoCupsMl, 473.176);

  const factor = computeConversionFactor(twoCupsMl, 240);
  assert.ok(factor !== null);

  assert.equal(applyConversionFactor(VOLUME_UNIT_ML.cup, factor), 120);
  assert.equal(applyConversionFactor(VOLUME_UNIT_ML.tbsp, factor), 7.5);
  assert.equal(applyConversionFactor(VOLUME_UNIT_ML.tsp, factor), 2.5);

  // Also verify with 12-decimal persisted factor precision (numeric(24, 12)).
  const persistedFactor = Number(factor.toFixed(12));
  assert.equal(applyConversionFactor(VOLUME_UNIT_ML.cup, persistedFactor), 120);
  assert.equal(
    applyConversionFactor(VOLUME_UNIT_ML.tbsp, persistedFactor),
    7.5,
  );
  assert.equal(applyConversionFactor(VOLUME_UNIT_ML.tsp, persistedFactor), 2.5);
});

test('factor math: rejects zero, negative, non-finite, out-of-bounds, and zero-rounding values', () => {
  assert.equal(computeConversionFactor(0, 240), null);
  assert.equal(computeConversionFactor(-10, 240), null);
  assert.equal(computeConversionFactor(NaN, 240), null);
  assert.equal(computeConversionFactor(Infinity, 240), null);
  assert.equal(computeConversionFactor(100, 0), null);
  assert.equal(computeConversionFactor(100, -5), null);
  assert.equal(computeConversionFactor(100, Infinity), null);
  assert.equal(computeConversionFactor(1e-15, 1), null);
  assert.equal(computeConversionFactor(1e15, 1), null);

  assert.equal(roundBaseUnitAmount(0), null);
  assert.equal(roundBaseUnitAmount(-1), null);
  assert.equal(roundBaseUnitAmount(NaN), null);
  assert.equal(roundBaseUnitAmount(Infinity), null);
  assert.equal(roundBaseUnitAmount(0.0004), null);
  assert.equal(roundBaseUnitAmount(0.0005), 0.001);
  assert.equal(roundBaseUnitAmount(1e21), null);

  assert.equal(applyConversionFactor(1, 0.0001), null);
  assert.equal(applyConversionFactor(1e21, 1), null);
});

test('calculateDiscrepancyPct computes relative difference against cached factor', () => {
  const cached = requireTestValue(
    computeConversionFactor(VOLUME_UNIT_ML.cup, 120),
  );
  const withinTolerance = requireTestValue(
    computeConversionFactor(VOLUME_UNIT_ML.cup, 138),
  );
  const aboveTolerance = requireTestValue(
    computeConversionFactor(VOLUME_UNIT_ML.cup, 200),
  );

  assert.equal(
    Number(
      requireTestValue(
        calculateDiscrepancyPct(cached, withinTolerance),
      ).toFixed(4),
    ),
    15,
  );
  assert.equal(
    Number(
      requireTestValue(calculateDiscrepancyPct(cached, aboveTolerance)).toFixed(
        2,
      ),
    ),
    66.67,
  );
  assert.equal(calculateDiscrepancyPct(0, withinTolerance), null);
  assert.equal(calculateDiscrepancyPct(cached, -1), null);
});

test('normalizeCountryCode and measurement convention enforce canonical format', () => {
  assert.equal(MEASUREMENT_CONVENTION, 'us_customary_ml');
  assert.equal(normalizeCountryCode('il'), 'IL');
  assert.equal(normalizeCountryCode(' US '), 'US');
  assert.equal(normalizeCountryCode('ISR'), null);
  assert.equal(normalizeCountryCode('1A'), null);
  assert.equal(normalizeCountryCode(''), null);
  assert.equal(normalizeCountryCode(null), null);
});

test('product clarification: generic flour matched to all-purpose wheat flour clarifies to all_purpose_flour', () => {
  const result = evaluateProductMatch(
    {
      extractedName: '1 cup sifted flour',
      rawMaterialName: 'flour',
      canonicalIngredient: 'flour',
    },
    {
      name: 'Osem All-Purpose Wheat Flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
    },
  );

  assert.deepEqual(result, {
    status: 'matched',
    canonicalIngredient: 'all_purpose_flour',
    clarifiedByProduct: true,
  });
});

test('product clarification: Hebrew all-purpose flour clarifies generic flour', () => {
  const result = evaluateProductMatch(
    {
      extractedName: 'כוס קמח מנופה',
      rawMaterialName: 'קמח',
      canonicalIngredient: 'flour',
    },
    {
      name: 'קמח לבן רב תכליתי שטיבל 1 ק"ג',
      rawMaterialName: 'קמח רב תכליתי',
    },
  );

  assert.deepEqual(result, {
    status: 'matched',
    canonicalIngredient: 'all_purpose_flour',
    clarifiedByProduct: true,
  });
});

test('product clarification: generic flour matched to generic flour remains generic and unresolved', () => {
  const result = evaluateProductMatch(
    {
      extractedName: '1 cup flour',
      rawMaterialName: 'flour',
      canonicalIngredient: 'flour',
    },
    {
      name: 'Generic Flour 1kg',
      rawMaterialName: 'flour',
    },
  );

  assert.equal(result.status, 'matched');
  assert.equal(result.clarifiedByProduct, false);
  assert.equal(result.canonicalIngredient, 'flour');
  assert.equal(isGenericCanonicalIngredient(result.canonicalIngredient), true);
});

test('product contradiction: rejects wheat flour for almond flour even when canonicalIngredient is set or omitted', () => {
  const withCanonical = evaluateProductMatch(
    {
      extractedName: '100 g almond flour',
      rawMaterialName: 'almond flour',
      canonicalIngredient: 'almond_flour',
    },
    {
      name: 'Wheat Flour 1kg',
      rawMaterialName: 'wheat flour',
    },
  );
  assert.equal(withCanonical.status, 'contradicted');

  const withoutCanonical = evaluateProductMatch(
    {
      extractedName: '100 g almond flour',
      rawMaterialName: 'almond flour',
    },
    {
      name: 'All-Purpose Wheat Flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
    },
  );
  assert.equal(withoutCanonical.status, 'contradicted');
});

test('product contradiction: rejects conflicting subtypes within flour, sugar, and oil families', () => {
  assert.equal(
    evaluateProductMatch(
      {
        extractedName: '1 cup whole wheat flour',
        rawMaterialName: 'whole wheat flour',
        canonicalIngredient: 'whole_wheat_flour',
      },
      { name: 'All-Purpose Flour 1kg', rawMaterialName: 'all-purpose flour' },
    ).status,
    'contradicted',
  );

  assert.equal(
    evaluateProductMatch(
      {
        extractedName: '1 cup brown sugar',
        rawMaterialName: 'brown sugar',
        canonicalIngredient: 'brown_sugar',
      },
      { name: 'Powdered Sugar 500g', rawMaterialName: 'powdered sugar' },
    ).status,
    'contradicted',
  );

  assert.equal(
    evaluateProductMatch(
      {
        extractedName: '2 tbsp olive oil',
        rawMaterialName: 'olive oil',
        canonicalIngredient: 'olive_oil',
      },
      { name: 'Canola Oil 1L', rawMaterialName: 'canola oil' },
    ).status,
    'contradicted',
  );
});

test('product matching: brand names and package weights do not affect canonical identity', () => {
  const brandA = evaluateProductMatch(
    {
      extractedName: '1 cup all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      canonicalIngredient: 'all_purpose_flour',
    },
    {
      name: 'Brand A All-Purpose Wheat Flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
    },
  );
  const brandB = evaluateProductMatch(
    {
      extractedName: '1 cup plain flour',
      rawMaterialName: 'plain flour',
      canonicalIngredient: 'all_purpose_flour',
    },
    { name: 'Brand B Plain Flour 2kg', rawMaterialName: 'plain flour' },
  );

  assert.deepEqual(brandA, {
    status: 'matched',
    canonicalIngredient: 'all_purpose_flour',
    clarifiedByProduct: false,
  });
  assert.deepEqual(brandB, {
    status: 'matched',
    canonicalIngredient: 'all_purpose_flour',
    clarifiedByProduct: false,
  });
});

test('resolveIngredientConversionPlan: compatible units use deterministic math and still reject contradictory products', () => {
  const compatible = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 kg all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 1,
      rawSrcUnit: 'kg',
      baseUnit: 'g',
      baseUnitAmount: 1000,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
      estimatedEquivalents: { g: 9999 },
    },
    product: {
      name: 'All-Purpose Flour 1kg',
      rawMaterialName: 'all-purpose flour',
      baseUnit: 'g',
    },
    targetBaseUnit: 'g',
  });
  assert.deepEqual(compatible, {
    status: 'compatible',
    baseUnit: 'g',
    baseUnitAmount: 1000,
  });

  const contradictedSameUnit = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '200 g almond flour',
      rawMaterialName: 'almond flour',
      quantity: 200,
      rawSrcUnit: 'g',
      baseUnit: 'g',
      baseUnitAmount: 200,
      canonicalIngredient: 'almond_flour',
      preparation: 'standard',
    },
    product: {
      name: 'Wheat Flour 1kg',
      rawMaterialName: 'wheat flour',
      baseUnit: 'g',
    },
    targetBaseUnit: 'g',
  });
  assert.equal(contradictedSameUnit.status, 'contradicted');
});

test('resolveIngredientConversionPlan: clarified sifted flour keeps sifted preparation and enforces estimate assumption alignment', () => {
  const genericEstimate = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup sifted flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'flour',
      preparation: 'sifted',
      estimateAssumedIngredient: 'flour',
      estimateAssumedPreparation: 'sifted',
      estimatedEquivalents: { g: 110 },
    },
    product: {
      name: 'All-purpose wheat flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
      baseUnit: 'g',
    },
    targetBaseUnit: 'g',
  });

  assert.equal(genericEstimate.status, 'needs_conversion');
  assert.deepEqual(genericEstimate.key, {
    countryCode: 'IL',
    canonicalIngredient: 'all_purpose_flour',
    preparation: 'sifted',
    fromUnit: 'ml',
    toUnit: 'g',
    measurementConvention: MEASUREMENT_CONVENTION,
  });
  assert.equal(genericEstimate.freshEstimate.eligible, false);

  const explicitEstimate = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup sifted flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'flour',
      preparation: 'sifted',
      estimateAssumedIngredient: 'all_purpose_flour',
      estimateAssumedPreparation: 'sifted',
      estimatedEquivalents: { g: 110 },
    },
    product: {
      name: 'All-purpose wheat flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
      baseUnit: 'g',
    },
    targetBaseUnit: 'g',
  });

  assert.equal(explicitEstimate.status, 'needs_conversion');
  assert.equal(explicitEstimate.freshEstimate.eligible, true);
  assert.equal(
    explicitEstimate.freshEstimate.estimate.roundedBaseUnitAmount,
    110,
  );

  const genericMatchedToGeneric = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'flour',
      preparation: 'standard',
      estimatedEquivalents: { g: 120 },
    },
    product: { name: 'Generic Flour', rawMaterialName: 'flour', baseUnit: 'g' },
    targetBaseUnit: 'g',
  });
  assert.equal(genericMatchedToGeneric.status, 'unresolved');
});

test('measurement-order fixtures: sifted vs sifted-afterward and chopped vs chopped-afterward produce distinct keys', () => {
  const siftedBefore = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup sifted all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'sifted',
    },
    targetBaseUnit: 'g',
  });
  const siftedAfter = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup all-purpose flour, then sift',
      rawMaterialName: 'all-purpose flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'sifted_afterward',
    },
    targetBaseUnit: 'g',
  });
  assert.equal(siftedBefore.status, 'needs_conversion');
  assert.equal(siftedAfter.status, 'needs_conversion');
  assert.equal(siftedBefore.key.preparation, 'sifted');
  assert.equal(siftedAfter.key.preparation, 'standard');

  const choppedBefore = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup chopped almonds',
      rawMaterialName: 'almonds',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'almonds',
      preparation: 'chopped',
    },
    targetBaseUnit: 'g',
  });
  const choppedAfter = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup almonds, then chop',
      rawMaterialName: 'almonds',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'almonds',
      preparation: 'chopped_afterward',
    },
    targetBaseUnit: 'g',
  });
  assert.equal(choppedBefore.status, 'needs_conversion');
  assert.equal(choppedAfter.status, 'needs_conversion');
  assert.equal(choppedBefore.key.preparation, 'chopped');
  assert.equal(choppedAfter.key.preparation, 'standard');
});

test('piece fixtures: standard onion, large onion, medium onions, garlic clove vs head vs bare garlic, and unknown package', () => {
  const unsizedOnion = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 onion',
      rawMaterialName: 'onion',
      quantity: 1,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 1,
      canonicalIngredient: 'yellow_onion',
      preparation: 'standard',
      estimatedEquivalents: { g: 110, each: 1 },
    },
    targetBaseUnit: 'g',
  });
  const largeOnion = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 large onion',
      rawMaterialName: 'onion',
      quantity: 1,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 1,
      canonicalIngredient: 'yellow_onion',
      preparation: 'standard',
      pieceDescriptor: 'large',
      estimateAssumedIngredient: 'yellow_onion',
      estimateAssumedPreparation: 'large',
      estimatedEquivalents: { g: 150, each: 1 },
    },
    targetBaseUnit: 'g',
  });
  const mediumOnions = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '2 medium onions',
      rawMaterialName: 'onion',
      quantity: 2,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 2,
      canonicalIngredient: 'yellow_onion',
      pieceDescriptor: 'medium',
      estimatedEquivalents: { g: 220, each: 2 },
    },
    targetBaseUnit: 'g',
  });

  assert.equal(unsizedOnion.status, 'needs_conversion');
  assert.equal(unsizedOnion.key.preparation, 'standard');
  assert.equal(unsizedOnion.freshEstimate.eligible, true);

  assert.equal(largeOnion.status, 'needs_conversion');
  assert.equal(largeOnion.key.preparation, 'large');
  assert.equal(largeOnion.freshEstimate.eligible, true);

  assert.equal(mediumOnions.status, 'needs_conversion');
  assert.equal(mediumOnions.key.preparation, 'medium');
  assert.equal(mediumOnions.freshEstimate.eligible, true);
  assert.equal(mediumOnions.freshEstimate.estimate.factor, 110);
  assert.equal(mediumOnions.freshEstimate.estimate.roundedBaseUnitAmount, 220);

  const garlicClove = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '2 garlic cloves',
      rawMaterialName: 'garlic',
      quantity: 2,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 2,
      canonicalIngredient: 'garlic',
      pieceDescriptor: 'clove',
      estimatedEquivalents: { g: 10 },
    },
    targetBaseUnit: 'g',
  });
  const garlicHead = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 garlic head',
      rawMaterialName: 'garlic',
      quantity: 1,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 1,
      canonicalIngredient: 'garlic',
      pieceDescriptor: 'head',
      estimatedEquivalents: { g: 50 },
    },
    targetBaseUnit: 'g',
  });
  const bareGarlicInput = {
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 garlic',
      rawMaterialName: 'garlic',
      quantity: 1,
      rawSrcUnit: 'each',
      baseUnit: 'each',
      baseUnitAmount: 1,
      canonicalIngredient: 'garlic',
      preparation: 'chopped',
      estimatedEquivalents: { g: 5 },
    },
    targetBaseUnit: 'g',
  };
  const bareGarlic = resolveIngredientConversionPlan(bareGarlicInput);
  const bareGarlicCount = resolveIngredientConversionPlan({
    ...bareGarlicInput,
    targetBaseUnit: 'each',
  });
  const unknownButterPackage = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 package butter',
      rawMaterialName: 'butter',
      quantity: 1,
      rawSrcUnit: 'package',
      baseUnit: 'each',
      baseUnitAmount: 1,
      canonicalIngredient: 'butter',
      pieceDescriptor: 'package',
      estimatedEquivalents: { g: 200 },
    },
    targetBaseUnit: 'g',
  });

  assert.equal(garlicClove.status, 'needs_conversion');
  assert.equal(garlicClove.key.preparation, 'clove');
  assert.equal(garlicHead.status, 'needs_conversion');
  assert.equal(garlicHead.key.preparation, 'head');
  assert.equal(bareGarlic.status, 'unresolved');
  assert.equal(bareGarlicCount.status, 'unresolved');
  assert.equal(unknownButterPackage.status, 'unresolved');
});

test('reverse direction, single-direction enforcement, conflicting equivalents, and multilingual/country keys', () => {
  const reverse = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '90 g olive oil',
      rawMaterialName: 'olive oil',
      quantity: 90,
      rawSrcUnit: 'g',
      baseUnit: 'g',
      baseUnitAmount: 90,
      canonicalIngredient: 'olive_oil',
      preparation: 'standard',
      estimatedEquivalents: { ml: 100 },
    },
    targetBaseUnit: 'ml',
  });
  assert.equal(reverse.status, 'needs_conversion');
  assert.equal(reverse.key.fromUnit, 'g');
  assert.equal(reverse.key.toUnit, 'ml');
  assert.equal(reverse.freshEstimate.eligible, true);
  assert.equal(reverse.freshEstimate.estimate.roundedBaseUnitAmount, 100);

  const conflictingEquivalents = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 2,
      rawSrcUnit: 'cups',
      baseUnit: 'ml',
      baseUnitAmount: 473.176,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
      estimatedEquivalents: { g: 240, ml: 100 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(conflictingEquivalents.status, 'needs_conversion');
  assert.equal(conflictingEquivalents.freshEstimate.eligible, false);

  const zeroRoundingEstimate = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 tsp saffron',
      rawMaterialName: 'saffron',
      quantity: 1,
      rawSrcUnit: 'tsp',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.tsp,
      canonicalIngredient: 'saffron',
      preparation: 'standard',
      estimatedEquivalents: { g: 0.0004 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(zeroRoundingEstimate.status, 'needs_conversion');
  assert.equal(zeroRoundingEstimate.freshEstimate.eligible, false);

  const englishIL = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 2,
      rawSrcUnit: 'cups',
      baseUnit: 'ml',
      baseUnitAmount: 473.176,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
    },
    targetBaseUnit: 'g',
  });
  const hebrewIL = resolveIngredientConversionPlan({
    countryCode: 'il',
    ingredient: {
      extractedName: '2 כוסות קמח רב תכליתי',
      rawMaterialName: 'קמח רב תכליתי',
      quantity: 2,
      rawSrcUnit: 'כוסות',
      baseUnit: 'ml',
      baseUnitAmount: 473.176,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
    },
    targetBaseUnit: 'g',
  });
  const englishUS = resolveIngredientConversionPlan({
    countryCode: 'US',
    ingredient: {
      extractedName: '2 cups all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 2,
      rawSrcUnit: 'cups',
      baseUnit: 'ml',
      baseUnitAmount: 473.176,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
    },
    targetBaseUnit: 'g',
  });

  assert.equal(englishIL.status, 'needs_conversion');
  assert.equal(hebrewIL.status, 'needs_conversion');
  assert.equal(englishUS.status, 'needs_conversion');
  assert.deepEqual(englishIL.key, hebrewIL.key);
  assert.notEqual(englishIL.key.countryCode, englishUS.key.countryCode);
  assert.equal(
    englishIL.key.measurementConvention,
    englishUS.key.measurementConvention,
  );
});

test('estimate eligibility: rejects mismatched assumed preparation, omitted assumption after clarification, and wrong-direction equivalents', () => {
  const wrongPreparation = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup sifted all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'sifted',
      estimateAssumedIngredient: 'all_purpose_flour',
      estimateAssumedPreparation: 'standard',
      estimatedEquivalents: { g: 120 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(wrongPreparation.status, 'needs_conversion');
  assert.equal(wrongPreparation.freshEstimate.eligible, false);

  const omittedAssumptionAfterClarification = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup sifted flour',
      rawMaterialName: 'flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'flour',
      preparation: 'sifted',
      estimatedEquivalents: { g: 110 },
    },
    product: {
      name: 'All-Purpose Wheat Flour 1kg',
      rawMaterialName: 'all-purpose wheat flour',
    },
    targetBaseUnit: 'g',
  });
  assert.equal(omittedAssumptionAfterClarification.status, 'needs_conversion');
  assert.equal(
    omittedAssumptionAfterClarification.key.canonicalIngredient,
    'all_purpose_flour',
  );
  assert.equal(
    omittedAssumptionAfterClarification.freshEstimate.eligible,
    false,
  );

  const wrongDirectionOnly = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup all-purpose flour',
      rawMaterialName: 'all-purpose flour',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'all_purpose_flour',
      preparation: 'standard',
      estimatedEquivalents: { ml: 236.588 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(wrongDirectionOnly.status, 'needs_conversion');
  assert.equal(wrongDirectionOnly.freshEstimate.eligible, false);

  const packedBrownSugar = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup packed brown sugar',
      rawMaterialName: 'brown sugar',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'brown_sugar',
      preparation: 'packed',
      estimatedEquivalents: { g: 220 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(packedBrownSugar.status, 'needs_conversion');
  assert.equal(packedBrownSugar.key.preparation, 'packed');
  assert.equal(packedBrownSugar.freshEstimate.eligible, true);

  const cookedRice = resolveIngredientConversionPlan({
    countryCode: 'IL',
    ingredient: {
      extractedName: '1 cup cooked white rice',
      rawMaterialName: 'white rice',
      quantity: 1,
      rawSrcUnit: 'cup',
      baseUnit: 'ml',
      baseUnitAmount: VOLUME_UNIT_ML.cup,
      canonicalIngredient: 'white_rice',
      preparation: 'cooked',
      estimatedEquivalents: { g: 158 },
    },
    targetBaseUnit: 'g',
  });
  assert.equal(cookedRice.status, 'needs_conversion');
  assert.equal(cookedRice.key.preparation, 'cooked');
  assert.equal(cookedRice.freshEstimate.eligible, true);
});
