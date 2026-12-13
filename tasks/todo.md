# Task Breakdown: Automatic Ingredient Conversion for Scanned Recipe Costing

Plan: [tasks/plan.md](plan.md) · Spec: [docs/recipe-conversion-spec.md](../docs/recipe-conversion-spec.md)

---

## Task 1: Add conversion cache schema, provenance columns, and migration

**Description:** Define the country-scoped `ingredient_conversions` and `ingredient_conversion_discrepancies` tables (without tenant RLS or shop-identifying columns) and extend `recipe_ingredients` with line-level conversion provenance columns (`conversionFactorId`, `conversionSource`, `conversionMode`, `appliedConversionFactor`). Add the configurable `RECIPE_CONVERSION_DISCREPANCY_PCT` setting (default `15`) to `src/env.ts`, generate/write the fresh pre-alpha SQL migration in `drizzle/`, and add a PostgreSQL schema constraint test verifying active-key uniqueness and soft-invalidation (`status = 'invalidated'`).

**Acceptance criteria:**
- [x] `ingredient_conversions` enforces canonical 2-letter uppercase `country_code`, positive finite `factor` (`numeric(24, 12)`), non-negative `confirmation_count` / `discrepancy_count`, `status` (`active` | `invalidated`), and at most one `active` row per `(country_code, canonical_ingredient, preparation, from_unit, to_unit, measurement_convention)`.
- [x] `ingredient_conversion_discrepancies` records `factor_id`, `cached_factor`, `fresh_factor`, `from_unit`, `to_unit`, `difference_pct`, `tolerance_pct`, optional `fresh_model_version`, and `observed_at`, with zero shop, recipe, line, or price columns; `recipe_ingredients` stores nullable provenance fields with RLS preserved.
- [x] `env.RECIPE_CONVERSION_DISCREPANCY_PCT` defaults to `15` and validates positive finite percentages; `npm run db:validate` passes on the new migration.

**Verification:**
- [x] Tests pass: `npm run db:validate` and `npm run test:postgres -- scripts/recipe-conversion-schema.integration.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Confirm `ingredient_conversions` allows inserting a new `active` row for a key after the previous row is updated to `status = 'invalidated'`.

**Dependencies:** None

**Files likely touched:**
- `src/db/schema/catalog.ts`
- `src/env.ts`
- `drizzle/0002_recipe_ingredient_conversions.sql`
- `drizzle/meta/_journal.json`
- `scripts/recipe-conversion-schema.integration.test.ts`

**Estimated scope:** Medium: 5 files

---

## Task 2: Extend Gemini recipe extraction and Hebrew cup normalization

**Description:** Supply the server's exact volume ratios (`1 cup = 236.588 ml`, `1 tbsp = 14.7868 ml`, `1 tsp = 4.92892 ml`) in `EXTRACT_RECIPE_PROMPT` and extend `RECIPE_SCHEMA` and `parseRecipeExtraction` with optional normalized English conversion fields (`canonicalIngredient`, `preparation`, `pieceDescriptor`, `estimateAssumedIngredient`, `estimateAssumedPreparation`, and line-total `estimatedEquivalents` for `g`, `ml`, `each`) plus the winning `modelVersion` from `walkModels`. Add Hebrew cup (`כוס` / `כוסות`) recognition to `HEBREW_VOLUME_REGEX` so Hebrew and English volume measures normalize to identical `ml` amounts.

**Acceptance criteria:**
- [x] `parseRecipeExtraction` sanitizes and parses all optional conversion fields and positive finite equivalents while returning `null`/omitted fields cleanly when Gemini omits them or returns malformed values, preserving ordinary extraction and local display/search names.
- [x] `extractRecipe` surfaces the winning Gemini model identifier alongside the parsed `RecipeExtraction`, and `EXTRACT_RECIPE_PROMPT` embeds the exact volume constants exported from `src/lib/supermarket/conversion.ts`.
- [x] `convertRecipeToBaseUnits` normalizes `כוס` and `כוסות` to `236.588 ml` per cup while continuing to reject unknown, compound, and package units.

**Verification:**
- [x] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/gemini.test.ts scripts/recipe-conversion.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Inspect prompt string and unit fixtures to verify `236.588`, `14.7868`, and `4.92892` come from one shared source of truth.

**Dependencies:** None

**Files likely touched:**
- `src/lib/supermarket/conversion.ts`
- `src/lib/gemini.ts`
- `scripts/gemini.test.ts`
- `scripts/recipe-conversion.test.ts`

**Estimated scope:** Medium: 4 files

---

## Task 3: Build pure ingredient identity, clarification, and factor validation module

**Description:** Create a pure, deterministic domain module `src/lib/recipeIngredientConversion.ts` that resolves a scanned line's final cache key `(countryCode, canonicalIngredient, preparation, fromUnit, toUnit, measurementConvention)`, applies product-assisted clarification for generic recipe names while rejecting contradictory product matches (even when units already match), enforces measurement-time preparation and piece-size rules (average `standard` for unsized identifiable pieces vs. unresolved for bare `1 garlic` or unknown-size packages), verifies estimate assumption alignment, and validates positive finite multipliers and 3-decimal rounded target quantities.

**Acceptance criteria:**
- [x] Generic ingredients clarified by a consistent matched product adopt the specific canonical identity while keeping recipe measurement preparation (e.g., `sifted flour` + `all-purpose wheat flour` → `all_purpose_flour` + `sifted`), whereas conflicting matches (`almond flour` + `wheat flour`) are rejected even when both use `g`.
- [x] An extracted estimate is eligible for costing, caching, or discrepancy comparison only when its assumed ingredient and preparation match the final key, its portion/piece identity is unambiguous, and the resulting `baseUnitAmount` is positive, finite, within `numeric(24, 3)` bounds, and does not round to `0.000`.
- [x] Applying the `240 / 473.176` g/ml factor to `1 cup`, `1 tbsp`, and `1 tsp` yields `120.000 g`, `7.500 g`, and `2.500 g` respectively after rounding.

**Verification:**
- [x] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/recipe-ingredient-conversion.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verify measurement-order fixtures (`sifted` vs. sifted-afterward, `chopped` vs. chopped-afterward) and piece fixtures (`standard` onion, `large` onion, `clove` vs. `head` vs. bare `garlic`) produce distinct keys or unresolved results as specified.

**Dependencies:** Task 2

**Files likely touched:**
- `src/lib/recipeIngredientConversion.ts`
- `scripts/recipe-ingredient-conversion.test.ts`

**Estimated scope:** Small: 2 files

---

## Checkpoint: After Tasks 1-3
- [x] `npm run db:validate`, `npm run typecheck`, `npm run typecheck:test`, and all unit tests pass
- [x] Application builds without errors (`npm run build`)
- [x] Schema migration and pure conversion math cover all identity, preparation, clarification, and validation rules
- [x] Review with human if any schema or prompt assumptions need adjustment before wiring persistence

---

## Task 4: Implement transactional conversion cache and passive discrepancy repository

**Description:** Create `src/lib/recipeConversionCache.ts` to perform exact active-factor lookups by country key inside a database transaction, race-safely insert new factors on a cache miss (reusing the winning row if a concurrent transaction inserted first), and execute C1 passive discrepancy tracking on cache hits when a valid fresh estimate matches the final key—incrementing `confirmationCount` at or below `RECIPE_CONVERSION_DISCREPANCY_PCT` (15%) or incrementing `discrepancyCount` and inserting one `ingredient_conversion_discrepancies` row above tolerance without replacing the cached factor.

**Acceptance criteria:**
- [x] Exact lookups match only `status = 'active'` entries for the shop's `countryCode`, `canonicalIngredient`, `preparation`, `fromUnit`, `toUnit`, and `measurementConvention`, ignoring brand/SKU/price and never expiring by TTL or model upgrade.
- [x] Concurrent writes or repeated identical keys in one scan produce at most one active factor, preserve the winning factor's provenance and `modelVersion`, and count each compared scan line at most once.
- [x] Discrepancy comparisons normalize fresh and cached multipliers to the same base units before rounding; differences `<= 15%` (e.g., `138 g/cup` vs. `120 g/cup`) increment only `confirmationCount`, while differences `> 15%` (e.g., `200 g/cup` vs. `120 g/cup`, `66.67%`) increment `discrepancyCount`, insert one discrepancy row with `freshModelVersion`, and still cost with the cached factor.

**Verification:**
- [x] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/recipe-conversion-cache.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Confirm discrepancy payloads and return objects contain zero shop IDs, recipe text, line IDs, or product prices.

**Dependencies:** Task 1, Task 3

**Files likely touched:**
- `src/lib/recipeConversionCache.ts`
- `scripts/support/fakeDb.ts`
- `scripts/recipe-conversion-cache.test.ts`

**Estimated scope:** Medium: 3 files

---

## Task 5: Wire automatic conversion into recipe scan worker with post-commit logging

**Description:** Integrate the 8-step resolution flow into `processRecipe` and `saveRecipe` (`src/modules/processing/`). Keep Gemini extraction and supermarket fallback HTTP calls outside the DB transaction; load matched shop inventory metadata/base units so strict inventory precedence, single top-ranked supermarket matching, product clarification, and contradiction rejection run uniformly; resolve incompatible units via `recipeConversionCache` inside the `saveRecipe` transaction; persist resolved `baseUnit`, `baseUnitAmount`, and provenance on `recipe_ingredients`; and emit post-commit structured logs (`hit`, `miss`, `discrepancy`, `unresolved`) via `committedLog`.

**Acceptance criteria:**
- [x] Compatible units use deterministic math and bypass the conversion cache; incompatible units with a valid price resolve via cache hit or fresh Gemini estimate, persist `baseUnit` / `baseUnitAmount` in the pricing unit plus line provenance, and preserve original `quantity` and `rawSrcUnit`.
- [x] Inventory matches with missing cost or failed conversion never fall back to supermarket prices; failed or contradictory top-ranked supermarket matches never cascade to lower-ranked products; unresolved lines keep `baseUnit = null`, `baseUnitAmount = null`, and `lineCost = null` without blocking valid sibling lines.
- [x] Failed recipe saves roll back all factor inserts, counter increments, and discrepancy rows and emit no committed discrepancy logs; committed scans emit structured conversion outcome logs without leaking shop data in discrepancy events.

**Verification:**
- [x] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/processing-commit.test.ts scripts/worker.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Trace `processRecipe` end-to-end on a 2-cup flour fixture to verify `240.000 g` is persisted and `costRecipe` returns `₪2.40` and `linked = true`.

**Dependencies:** Task 4

**Files likely touched:**
- `src/modules/processing/processing.service.ts`
- `src/modules/processing/processing.persistence.ts`
- `src/lib/recipePriceFallback.ts`
- `scripts/processing-commit.test.ts`

**Estimated scope:** Medium: 4 files

---

## Checkpoint: After Tasks 4-5
- [x] All unit and worker tests pass (`npm test`)
- [x] Application builds without errors (`npm run build`)
- [x] End-to-end worker scan-to-save flow populates cache, reuses factors, and logs discrepancies post-commit
- [ ] Review with human if any worker transaction or logging details need adjustment

---

## Task 6: Preserve unchanged conversions and invalidate stale edits in recipe mutations

**Description:** Update `RecipePersistence.editRecipe`, `RecipePersistence.verifyRecipe`, and `src/lib/recipeEdits.ts` so that saving recipe edits or verifying a recipe preserves a line's previously resolved conversion (`baseUnit`, `baseUnitAmount`, and provenance) when the line's ingredient identity, `quantity`, `rawSrcUnit`, and linked product's target `baseUnit` are unchanged (even though the frontend payload omits `baseUnitAmount`), while immediately clearing stale converted values whenever the ingredient, measurement, or product base unit changes. Keep public recipe response contracts unchanged (no client-facing estimate indicator in V1).

**Acceptance criteria:**
- [x] Verifying a scanned recipe or editing metadata / sibling lines preserves unchanged estimated lines' `baseUnit`, `baseUnitAmount`, and server-side provenance, and compatible same-unit price updates automatically recalculate `lineCost` on read without a Gemini call.
- [x] Editing a converted line's ingredient name, `quantity`, `rawSrcUnit`, or relinking it to a product with a different `baseUnit` clears stale estimated conversion values and provenance so old grams are never paired with a new unit.
- [x] Soft-invalidating a cached factor in `ingredient_conversions` leaves previously saved recipes' `baseUnitAmount` and costs untouched on subsequent reads.

**Verification:**
- [x] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/recipe-editor.test.ts scripts/recipe-field-contract.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verify `GET /api/v1/recipes/:id` response shape matches existing `RecipeDetailDto` with no unapproved client fields added.

**Dependencies:** Task 1

**Files likely touched:**
- `src/lib/recipeEdits.ts`
- `src/modules/recipes/recipe.persistence.ts`
- `src/modules/recipes/contracts.ts`
- `scripts/recipe-editor.test.ts`

**Estimated scope:** Medium: 4 files

---

## Task 7: Align stock availability checks and order-delivery deductions with resolved base units

**Description:** Update `readRecipeCostIngredients` and `costRecipe` (`src/modules/recipes/recipe.costing.ts`) so stock availability checks compare the resolved `baseUnitAmount` against the matched shop inventory item's stock normalized to `baseUnit` (never raw recipe `quantity`) and exclude supermarket-only lines (`inventoryItemId === null`) from stock checks. Implement transactional batch inventory deduction when an order is marked delivered (`OrdersService.verify` / `OrdersPersistence`), locking matched `inventory_items` rows in ascending ID order and deducting `baseUnitAmount * (orderItem.quantity / recipe.yieldQuantity)` in the inventory item's units while skipping supermarket-only lines.

**Acceptance criteria:**
- [ ] For a recipe line of `2 cups` resolved to `240 g`, `costRecipe` reports `inStock = false` when matched shop inventory holds `200 g` (rather than comparing raw `2 <= 200`) and `inStock = true` when matched inventory holds `500 g`; supermarket-only lines do not participate in stock checks or deductions.
- [ ] Delivering an order (`POST /api/v1/orders/:id/verify`) for two batches of that recipe deducts `480 g` from the matched `500 g` inventory item and leaves `20 g`, while the recipe still displays `2 cups` per batch and previously completed orders remain immutable.
- [ ] Order verification concurrency guarantees (`409 CONFLICT` on competing cancel/deliver/delete) continue to pass without regression.

**Verification:**
- [ ] Tests pass: `npx tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/pricing.test.ts scripts/recipe-price-fallback.test.ts scripts/orders.test.ts`
- [ ] Build succeeds: `npm run build`
- [ ] Manual check: Run `npm run test:postgres -- scripts/order-transition.integration.test.ts scripts/nest-order-transition.integration.test.ts` to confirm order lifecycle compatibility.

**Dependencies:** Task 1

**Files likely touched:**
- `src/modules/recipes/recipe.costing.ts`
- `src/modules/recipes/recipe.persistence.ts`
- `src/modules/orders/orders.persistence.ts`
- `scripts/recipe-price-fallback.test.ts`
- `scripts/pricing.test.ts`

**Estimated scope:** Medium: 5 files

---

## Task 8: Add end-to-end PostgreSQL integration suite and run full verification

**Description:** Build `scripts/recipe-conversion.integration.test.ts` against a disposable PostgreSQL database to exercise every row of the spec's success criteria table end-to-end across scan processing, multi-shop same-country cache reuse (`IL`), cross-country isolation (`US`), shop data privacy, brand/SKU independence, concurrent scan race deduplication, retry idempotency, transaction rollback, passive 15% discrepancy history across Gemini model upgrades without TTL expiry, soft-invalidation, compatible price sync updates, retail pricing, order profitability, stock checks, and 2-batch (`480 g`) inventory deductions.

**Acceptance criteria:**
- [ ] `scripts/recipe-conversion.integration.test.ts` covers every success-criteria row in `docs/recipe-conversion-spec.md` using deterministic English and Hebrew fixtures against real PostgreSQL transactions and constraints.
- [ ] Concurrent scans for the same country/ingredient/preparation key across two shops in `IL` produce exactly one active factor, preserve shop data isolation, and record at most one observation per committed scan line.
- [ ] Full repository verification (`npm run verify`) and the PostgreSQL integration suites (`recipe-conversion`, `recipe-pricing-sync`, `recipe-pricing-dependencies`, `nest-order-transition`) pass with zero errors.

**Verification:**
- [ ] Tests pass: `npm run verify` and `npm run test:postgres -- scripts/recipe-conversion-schema.integration.test.ts scripts/recipe-conversion.integration.test.ts scripts/recipe-pricing-sync.integration.test.ts scripts/recipe-pricing-dependencies.integration.test.ts scripts/nest-order-transition.integration.test.ts`
- [ ] Build succeeds: `npm run build`
- [ ] Manual check: Cross-check each row of the "Worked example and success criteria" table in `docs/recipe-conversion-spec.md` against passing test assertions.

**Dependencies:** Task 5, Task 6, Task 7

**Files likely touched:**
- `scripts/recipe-conversion.integration.test.ts`
- `docs/recipe-conversion-spec.md`

**Estimated scope:** Small: 2 files

---

## Checkpoint: Complete
- [ ] All unit tests, type checks, migration checks, and PostgreSQL integration suites pass
- [ ] Application builds without errors (`npm run verify`)
- [ ] Every acceptance criterion in `docs/recipe-conversion-spec.md` is verified end-to-end
- [ ] Review completed implementation with human before merging
