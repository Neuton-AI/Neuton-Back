# Implementation Plan: Automatic Ingredient Conversion for Scanned Recipe Costing

Spec: [docs/recipe-conversion-spec.md](../docs/recipe-conversion-spec.md) · Decisions: [docs/recipe-conversion-decisions.md](../docs/recipe-conversion-decisions.md) · Task list: [tasks/todo.md](todo.md)

## Overview

Enable scanned recipes in English and Hebrew to automatically cost and link ingredients whose recipe measurement unit (`cup`, `tbsp`, `tsp`, `כוס`, counted pieces, etc.) differs from the matched shop inventory or supermarket product pricing unit (`g`, `ml`, `each`). During the existing Gemini recipe extraction call, request optional normalized English ingredient identity, preparation at time of measurement, piece descriptors, and line-level estimated equivalents (`g`, `ml`, `each`) using the server's exact volume ratios. Resolve compatible units deterministically first; for incompatible units, look up or populate a country-scoped PostgreSQL conversion cache (`shops.countryCode`), track passive discrepancies above a configurable 15% threshold in a dedicated history table, persist line-level provenance on `recipe_ingredients`, keep compatible price recosting and edit invalidation consistent, and align batch stock checks and order-delivery inventory deductions with resolved `baseUnitAmount`. All pre-alpha data is disposable; backward compatibility and backfills are out of scope.

## Dependency Graph

```text
Task 1: Conversion cache schema, provenance columns & migration
  │
  ├──► Task 2: Gemini extraction schema, prompt ratios, model version & Hebrew cup unit
  │      │
  │      └──► Task 3: Pure ingredient identity, product clarification & factor math module
  │             │
  │             └──► Task 4: Transactional conversion cache & passive discrepancy repository
  │                    │
  │                    └──► Task 5: Worker scan-to-save orchestration & post-commit logging
  │
  ├──► Task 6: Recipe edit stale-conversion invalidation & unchanged-line preservation
  │
  └──► Task 7: Base-unit stock availability checks & order-delivery batch deductions
         │
         └──► Task 8: End-to-end PostgreSQL integration & concurrency verification suite
```

## Architecture Decisions

- **Country-scoped shared tables without tenant RLS, shop-private provenance with RLS:** Follow the existing `general_prices` pattern in `src/db/schema/catalog.ts`. Create `ingredient_conversions` and `ingredient_conversion_discrepancies` as country-scoped shared tables (`country_code ~ '^[A-Z]{2}$'`, no shop IDs, recipe text, line IDs, or prices, and no tenant RLS), while storing per-line provenance (`conversion_factor_id`, `conversion_source`, `conversion_mode`, `applied_conversion_factor`) on shop-scoped `recipe_ingredients` (which keeps RLS enabled).
- **Single active factor per key via partial unique index:** Enforce at most one active factor per `(country_code, canonical_ingredient, preparation, from_unit, to_unit, measurement_convention)` using a partial unique index `WHERE status = 'active'`. Soft-invalidating a factor (`status = 'invalidated'`, updating `updated_at`) retains its UUID and discrepancy rows while allowing the next scan to insert a fresh `active` row. Concurrent scans racing on the same key use transactional conflict handling so losing writers reuse the winning active row without silent replacement.
- **No extra Gemini call and network I/O outside transactions:** Keep `extractRecipe` (Gemini) and `prepareRecipeFallbackPrices` (Scrapy) before `deps.db.transaction(...)` in `src/modules/processing/processing.service.ts`. Capture the winning `modelVersion` directly from `walkModels` in `src/lib/gemini.ts`. Supply the exact server ratios (`1 cup = 236.588 ml`, `1 tbsp = 14.7868 ml`, `1 tsp = 4.92892 ml`) in `EXTRACT_RECIPE_PROMPT` and add Hebrew cup (`כוס` / `כוסות`) support to `HEBREW_VOLUME_REGEX` in `src/lib/supermarket/conversion.ts` so Hebrew and English volume lines share identical deterministic ml normalization.
- **Product clarification and contradiction guard across inventory and supermarket matches:** Load matched shop inventory item names/units before conversion resolution alongside top-ranked supermarket fallback candidates (`selectFallbackProduct`, no lower-ranked cascade, no supermarket fallback when an inventory item matched). Reject contradictory products even when units already match; allow consistent product details to clarify generic recipe identities; require Gemini's estimate assumptions (`estimateAssumedIngredient`, `estimateAssumedPreparation`) to match the final resolved key before using the estimate for costing, caching, or discrepancy comparison.
- **Unchanged-line preservation vs. structural edit invalidation:** `Neuton-Front` submits `PATCH /api/v1/recipes/:id` and `POST /api/v1/recipes/:id/verify` ingredient arrays without `baseUnitAmount`. Inside `RecipePersistence.editRecipe` and `verifyRecipe`, compare each submitted line against the locked saved `recipe_ingredients` rows and target product `baseUnit`: preserve an existing converted `baseUnit`, `baseUnitAmount`, and provenance only when `(extractedName, rawMaterialName, quantity, rawSrcUnit, targetBaseUnit)` are unchanged; otherwise recompute deterministic conversion and clear stale estimated conversion fields to `null`.
- **Stock checks and batch deductions in resolved `baseUnitAmount`:** Update `costRecipe` (`src/modules/recipes/recipe.costing.ts`) so stock checks compare `recipeIngredients.baseUnitAmount` against matched `inventory_items` stock normalized to `inventoryItems.baseUnit` (never raw recipe `quantity`), and exclude supermarket-only lines (`inventoryItemId === null`) from stock checks and deductions (updating `scripts/recipe-price-fallback.test.ts` to match the approved Q7 contract). Wire transactional batch deduction into order fulfillment (`OrdersService.verify` / `OrdersPersistence`) locking matched `inventory_items` in ascending ID order after the order status transition succeeds, deducting `baseUnitAmount * (orderItem.quantity / recipe.yieldQuantity)` in the inventory item's units, and skipping orders with no inventory-linked recipe lines.
- **Post-commit structured logging:** Register conversion outcome logs (`hit`, `miss`, `discrepancy`, `unresolved`) through `committedLog` (`deps.afterCommit`) so rolled-back transactions never emit committed discrepancy or cache logs, and strip shop/recipe/price fields from discrepancy events.

## Task List

### Phase 1: Foundation & Pure Domain Logic
- [ ] Task 1: Add conversion cache schema, provenance columns, and migration
- [ ] Task 2: Extend Gemini recipe extraction and Hebrew cup normalization
- [ ] Task 3: Build pure ingredient identity, clarification, and factor validation module

### Checkpoint: Foundation & Pure Domain Logic
- [ ] `npm run db:validate`, `npm run typecheck`, `npm run typecheck:test`, and unit tests pass
- [ ] Migration parses cleanly and schema constraints enforce single active factor per country key

### Phase 2: Cache Persistence & Scan Pipeline
- [ ] Task 4: Implement transactional conversion cache and passive discrepancy repository
- [ ] Task 5: Wire automatic conversion into recipe scan worker with post-commit logging

### Checkpoint: End-to-End Scan Pipeline
- [ ] Worker scan flow resolves volume-to-weight and piece-to-weight lines for inventory and supermarket matches
- [ ] Passive discrepancy tracking records history and post-commit logs without extra Gemini calls

### Phase 3: Recipe Lifecycle, Stock Consistency & Release Verification
- [ ] Task 6: Preserve unchanged conversions and invalidate stale edits in recipe mutations
- [ ] Task 7: Align stock availability checks and order-delivery deductions with resolved base units
- [ ] Task 8: Add end-to-end PostgreSQL integration suite and run full verification

### Checkpoint: Complete
- [ ] Every success-criteria row in [docs/recipe-conversion-spec.md](../docs/recipe-conversion-spec.md) passes in unit and PostgreSQL integration suites
- [ ] `npm run verify` and PostgreSQL integration tests pass cleanly; ready for human review

## Parallelization Opportunities

- **Safe to parallelize:** Task 1 (DB schema & migration) and Task 2 (Gemini prompt/parser & Hebrew cup regex) touch disjoint files and have no dependency on each other. Once Task 1 lands, Task 6 (recipe edit invalidation) and Task 7 (stock checks & deductions) can also run in parallel with Tasks 3–5 if `recipe.persistence.ts` edits in Tasks 6 and 7 are coordinated.
- **Must be sequential:** Task 2 → Task 3 → Task 4 → Task 5 (extraction types feed pure conversion logic, which feeds cache persistence, which feeds worker orchestration), followed by Task 8 (final end-to-end PostgreSQL verification).

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Concurrent scans in the same country race to insert the first active factor | High | Enforce partial unique index `WHERE status = 'active'`; use transactional conflict handling (`ON CONFLICT DO NOTHING` + re-select active row) so losing transactions reuse the winner and compare their fresh estimate once. |
| BullMQ job retry double-counts a confirmation or discrepancy | Med | Check recipe claim status before extraction (`unverified` / `verified` short-circuit already exists) and keep cache counter updates + discrepancy row inserts inside the same `saveRecipe` DB transaction so failed attempts roll back completely. |
| Frontend `PATCH /recipes/:id` or `POST /recipes/:id/verify` omits `baseUnitAmount` and wipes valid scanned conversions | High | Match submitted lines against locked existing `recipe_ingredients` rows in `RecipePersistence`; preserve saved conversion & provenance when line inputs and target product `baseUnit` are unchanged, and clear them immediately on any change. |
| Existing `recipe-price-fallback.test.ts` and `order-transition.integration.test.ts` assumptions conflict with Q7 stock rules | Med | Update `recipe-price-fallback.test.ts` explicitly for the Q7 supermarket-only stock exclusion rule, and execute order-delivery inventory deductions only after the `orders` status update succeeds so stale-read conflict tests on temp `orders` tables remain unaffected. |
| Factor rounding loses precision (`1 tbsp` of `240 g / 2 cups` flour must yield `7.5 g`) | Med | Store `factor` with high numeric scale (e.g., `numeric(24, 12)`) and multiply unrounded deterministic base amounts before rounding `recipe_ingredients.base_unit_amount` to 3 decimal places. |

## Open Questions

- None. All V1 design decisions (Q1–Q8, including the configurable 15% discrepancy threshold and pre-alpha disposable-data scope) are approved in [docs/recipe-conversion-spec.md](../docs/recipe-conversion-spec.md) and [docs/recipe-conversion-decisions.md](../docs/recipe-conversion-decisions.md).
