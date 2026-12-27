import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { env, recipeConversionDiscrepancyPctSchema } from '../src/env.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const FORBIDDEN_SHARED_COLUMNS = [
  'shop_id',
  'manual_shop_id',
  'recipe_id',
  'recipe_ingredient_id',
  'line_id',
  'extracted_name',
  'raw_material_name',
  'price',
  'base_unit_cost',
  'line_cost',
];

function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

test('RECIPE_CONVERSION_DISCREPANCY_PCT defaults to 15 and validates positive finite percentages', () => {
  assert.equal(env.RECIPE_CONVERSION_DISCREPANCY_PCT, 15);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse(undefined), 15);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse(''), 15);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse('  '), 15);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse('15'), 15);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse('12.5'), 12.5);
  assert.equal(recipeConversionDiscrepancyPctSchema.parse('200'), 200);

  for (const invalid of ['0', '-5', 'NaN', 'Infinity', '-Infinity', 'abc']) {
    const result = recipeConversionDiscrepancyPctSchema.safeParse(invalid);
    assert.equal(
      result.success,
      false,
      `Expected ${invalid} to fail validation`,
    );
  }
});

test('ingredient_conversions enforces constraints, active-key uniqueness, and soft-invalidation', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const key = {
    countryCode: 'IL',
    canonicalIngredient: `all_purpose_flour_${randomUUID()}`,
    preparation: 'standard',
    fromUnit: 'ml',
    toUnit: 'g',
    measurementConvention: 'us_customary_ml',
  };

  try {
    await connection.begin(async (tx) => {
      const [first] = await tx<
        {
          id: string;
          status: string;
          confirmation_count: number;
          discrepancy_count: number;
          updated_at: Date;
        }[]
      >`
        INSERT INTO ingredient_conversions (
          country_code, canonical_ingredient, preparation, from_unit, to_unit,
          measurement_convention, factor, source, model_version
        ) VALUES (
          ${key.countryCode}, ${key.canonicalIngredient}, ${key.preparation},
          ${key.fromUnit}, ${key.toUnit}, ${key.measurementConvention},
          0.507210847549, 'gemini', 'gemini-3.1-flash-lite-preview'
        )
        RETURNING id, status, confirmation_count, discrepancy_count, updated_at
      `;
      assert.ok(first);
      assert.equal(first.status, 'active');
      assert.equal(first.confirmation_count, 0);
      assert.equal(first.discrepancy_count, 0);

      // Duplicate active row for the exact same key must fail with unique violation (23505).
      await assert.rejects(
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES (
              ${key.countryCode}, ${key.canonicalIngredient}, ${key.preparation},
              ${key.fromUnit}, ${key.toUnit}, ${key.measurementConvention},
              0.550000000000, 'gemini'
            )
          `;
          }),
        (error: unknown) => isPgError(error, '23505'),
      );

      // Different country or preparation may coexist as active rows.
      await tx`
        INSERT INTO ingredient_conversions (
          country_code, canonical_ingredient, preparation, from_unit, to_unit,
          measurement_convention, factor, source
        ) VALUES
          ('US', ${key.canonicalIngredient}, ${key.preparation}, ${key.fromUnit}, ${key.toUnit}, ${key.measurementConvention}, 0.507210847549, 'gemini'),
          (${key.countryCode}, ${key.canonicalIngredient}, 'sifted', ${key.fromUnit}, ${key.toUnit}, ${key.measurementConvention}, 0.480000000000, 'gemini')
      `;

      // Record a discrepancy row against the first factor before soft-invalidating it.
      const [discrepancy] = await tx<{ id: string; observed_at: Date }[]>`
        INSERT INTO ingredient_conversion_discrepancies (
          factor_id, cached_factor, fresh_factor, from_unit, to_unit,
          difference_pct, tolerance_pct, fresh_model_version
        ) VALUES (
          ${first.id}, 0.507210847549, 0.845351412582, 'ml', 'g',
          66.6667, 15, 'gemini-3.5-flash'
        )
        RETURNING id, observed_at
      `;
      assert.ok(discrepancy?.id);
      assert.ok(discrepancy.observed_at instanceof Date);

      // Soft-invalidating the active row preserves its row + discrepancy history and unlocks a new active row.
      await tx`
        UPDATE ingredient_conversions
        SET status = 'invalidated'
        WHERE id = ${first.id}
      `;

      const [replacement] = await tx<{ id: string; status: string }[]>`
        INSERT INTO ingredient_conversions (
          country_code, canonical_ingredient, preparation, from_unit, to_unit,
          measurement_convention, factor, source, model_version
        ) VALUES (
          ${key.countryCode}, ${key.canonicalIngredient}, ${key.preparation},
          ${key.fromUnit}, ${key.toUnit}, ${key.measurementConvention},
          0.510000000000, 'gemini', 'gemini-3.5-flash'
        )
        RETURNING id, status
      `;
      assert.ok(replacement);
      assert.notEqual(replacement.id, first.id);
      assert.equal(replacement.status, 'active');

      // Discrepancy history remains attached to the invalidated factor.
      const history = await tx<{ id: string }[]>`
        SELECT id FROM ingredient_conversion_discrepancies WHERE factor_id = ${first.id}
      `;
      assert.equal(history.length, 1);

      // Multiple invalidated rows for the same key are allowed.
      await tx`
        UPDATE ingredient_conversions
        SET status = 'invalidated'
        WHERE id = ${replacement.id}
      `;

      // Invalid country_code, non-positive/NaN factor, negative counters, invalid status, and same-unit rows fail CHECK constraints (23514).
      const invalidInserts = [
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES ('il', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 0.5, 'gemini')
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 0, 'gemini')
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', -0.5, 'gemini')
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 'NaN'::numeric, 'gemini')
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source, confirmation_count
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 0.5, 'gemini', -1)
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source, discrepancy_count
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 0.5, 'gemini', -1)
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source, status
            ) VALUES ('IL', 'flour', 'standard', 'ml', 'g', 'us_customary_ml', 0.5, 'gemini', 'disabled')
          `;
          }),
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO ingredient_conversions (
              country_code, canonical_ingredient, preparation, from_unit, to_unit,
              measurement_convention, factor, source
            ) VALUES ('IL', 'flour', 'standard', 'g', 'g', 'us_customary_ml', 1, 'gemini')
          `;
          }),
      ];

      for (const runInvalid of invalidInserts) {
        await assert.rejects(runInvalid, (error: unknown) =>
          isPgError(error, '23514'),
        );
      }

      await tx`DELETE FROM ingredient_conversions WHERE canonical_ingredient = ${key.canonicalIngredient}`;
    });
  } finally {
    await connection.end({ timeout: 5 });
  }
});

test('shared conversion tables exclude shop data and RLS, while recipe_ingredients stores provenance with RLS', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const shopId = randomUUID();
  const recipeId = randomUUID();
  const canonicalIngredient = `all_purpose_flour_${randomUUID()}`;

  try {
    await connection.begin(async (tx) => {
      const rlsRows = await tx<{ relname: string; relrowsecurity: boolean }[]>`
        SELECT c.relname, c.relrowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('ingredient_conversions', 'ingredient_conversion_discrepancies', 'recipe_ingredients')
      `;
      const rlsByTable = new Map(
        rlsRows.map((row) => [row.relname, row.relrowsecurity]),
      );
      assert.equal(rlsByTable.get('ingredient_conversions'), false);
      assert.equal(
        rlsByTable.get('ingredient_conversion_discrepancies'),
        false,
      );
      assert.equal(rlsByTable.get('recipe_ingredients'), true);

      const sharedColumns = await tx<
        { table_name: string; column_name: string }[]
      >`
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('ingredient_conversions', 'ingredient_conversion_discrepancies')
      `;
      for (const { table_name, column_name } of sharedColumns) {
        assert.equal(
          FORBIDDEN_SHARED_COLUMNS.includes(column_name),
          false,
          `Unexpected shop/recipe/price column ${table_name}.${column_name}`,
        );
      }

      await tx`INSERT INTO shops (id, name, slug, country_code) VALUES (${shopId}, 'Conversion Test Shop', ${shopId}, 'IL')`;
      await tx`INSERT INTO recipes (id, shop_id, name) VALUES (${recipeId}, ${shopId}, 'Flour Bread')`;

      const [factor] = await tx<{ id: string }[]>`
        INSERT INTO ingredient_conversions (
          country_code, canonical_ingredient, preparation, from_unit, to_unit,
          measurement_convention, factor, source
        ) VALUES ('IL', ${canonicalIngredient}, 'standard', 'ml', 'g', 'us_customary_ml', 0.507210847549, 'gemini')
        RETURNING id
      `;
      assert.ok(factor);

      // Nullable provenance columns work both when omitted and when populated.
      await tx`
        INSERT INTO recipe_ingredients (
          shop_id, recipe_id, extracted_name, raw_material_name, quantity, raw_src_unit, base_unit, base_unit_amount
        ) VALUES (${shopId}, ${recipeId}, 'Salt', 'salt', 10, 'g', 'g', 10)
      `;

      const [convertedLine] = await tx<
        {
          conversion_factor_id: string | null;
          conversion_source: string | null;
          conversion_mode: string | null;
          applied_conversion_factor: string | null;
        }[]
      >`
        INSERT INTO recipe_ingredients (
          shop_id, recipe_id, extracted_name, raw_material_name, quantity, raw_src_unit,
          base_unit, base_unit_amount,
          conversion_factor_id, conversion_source, conversion_mode, applied_conversion_factor
        ) VALUES (
          ${shopId}, ${recipeId}, 'All-purpose flour', 'all-purpose flour', 2, 'cup',
          'g', 240.000,
          ${factor.id}, 'gemini', 'fresh_estimate', 0.507210847549
        )
        RETURNING conversion_factor_id, conversion_source, conversion_mode, applied_conversion_factor
      `;
      assert.ok(convertedLine);
      assert.equal(convertedLine.conversion_factor_id, factor.id);
      assert.equal(convertedLine.conversion_source, 'gemini');
      assert.equal(convertedLine.conversion_mode, 'fresh_estimate');
      assert.equal(convertedLine.applied_conversion_factor, '0.507210847549');

      // Invalid conversion_mode or non-positive applied_conversion_factor must fail CHECK constraints.
      await assert.rejects(
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO recipe_ingredients (
              shop_id, recipe_id, extracted_name, raw_material_name, quantity, raw_src_unit,
              conversion_mode
            ) VALUES (${shopId}, ${recipeId}, 'Flour', 'flour', 1, 'cup', 'manual_guess')
          `;
          }),
        (error: unknown) => isPgError(error, '23514'),
      );
      await assert.rejects(
        () =>
          tx.savepoint(async (sp) => {
            await sp`
            INSERT INTO recipe_ingredients (
              shop_id, recipe_id, extracted_name, raw_material_name, quantity, raw_src_unit,
              applied_conversion_factor
            ) VALUES (${shopId}, ${recipeId}, 'Flour', 'flour', 1, 'cup', 0)
          `;
          }),
        (error: unknown) => isPgError(error, '23514'),
      );

      await tx`DELETE FROM shops WHERE id = ${shopId}`;
      await tx`DELETE FROM ingredient_conversions WHERE id = ${factor.id}`;
    });
  } finally {
    await connection.end({ timeout: 5 });
  }
});
