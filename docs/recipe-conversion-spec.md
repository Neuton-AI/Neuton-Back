# Automatic ingredient conversion for scanned recipe costing

Approved · Initial backend release · [Decisions and deferred work](recipe-conversion-decisions.md) · [Implementation plan](../tasks/plan.md)

## Objective

A shop owner scans a recipe in English or Hebrew and receives a cost for each ingredient with a usable price and a defensible quantity in the pricing unit. A recipe measured in cups can use a flour price per kilogram. The server handles the conversion without asking the owner for a density or requiring staff to maintain a product table.

The scope is one outcome, costing a newly scanned recipe through the existing processing job and recipe read path. The cache is internal to that flow. All V1 design decisions (Q1–Q8) are incorporated below.

**Pre-alpha scope.** All existing data is disposable. Design for a fresh database using the new schema. Backward compatibility, data preservation, backfills and legacy fixtures are out of scope.

## Resolution rules

1. **Extract.** In the existing Gemini recipe request, preserve `extractedName`, `rawMaterialName`, `quantity` and `rawSrcUnit`. Request an optional normalized English ingredient identity, form at measurement and relevant portion descriptors. Require at least one positive equivalent for the **entire line** in `estimatedEquivalents`, keyed by `g`, `ml` or `each`. Omit inapplicable units. If any ingredient lacks a positive equivalent, try the next configured model. If all attempts fail, follow the existing extraction failure path. Keep local names for display and product search.
2. **Find a price.** Keep strict shop inventory precedence and country-specific supermarket search for unmatched lines. Never fall back to supermarket prices when a shop inventory item matched, even if its cost is missing or conversion fails. For supermarket fallback, evaluate only the single top-ranked product (`selectFallbackProduct`); do not cascade to lower-ranked matches on failure or contradiction. A matched inventory item with incompatible units goes through conversion. A missing price stays unresolved. A package weight describes the product sold and never supplies the recipe quantity.
3. **Use existing arithmetic first.** Keep the current early normalization to `g`, `ml` or `each`. After matching, compare that base unit with the selected pricing unit. If equal, use the deterministic amount and ignore estimates. Preserve existing rejection of unknown, compound and package measures. A usable source amount and target unit are required before attempting a conversion.
4. **Check for a saved conversion.** Find the same ingredient and preparation in the country of the current shop. Reuse a validated conversion if it covers the required units and uses the same measurement convention. On a hit, compare any valid fresh estimate using [passive discrepancy tracking](#passive-discrepancy-tracking). See [how the cache matches a scanned ingredient](#how-the-cache-matches-a-scanned-ingredient).
5. **Food measurement provider.** Deferred for this release. A cache miss proceeds directly to step 6. A future provider would take precedence over a fresh model estimate.
6. **Use the extracted estimate on a miss.** Select the equivalent in the pricing unit. Divide that total by the deterministic source base amount to obtain a multiplier. For counts, identify the piece first. If only its size is missing, use the average for that piece under the [measurement rules](#preparation-and-measurements). Only use the requested direction. Do not chain estimates. If matching or conversion fails, finish the remaining lines automatically.
7. **Validate and record.** Apply the checks below to fresh and cached values. Save eligible factors automatically with their origin. Keep the applied quantity and provenance on the recipe line so later reads can use the same conversion even if the cache changes.
8. **Cost and return.** Persist `baseUnit` and `baseUnitAmount` in the selected pricing unit for a successful conversion. Keep the original scanned amount and unit. Use existing unit cost, precision, completeness and retail pricing rules. Return the result through the existing recipe read path. A line is `linked` exactly when `lineCost` is non-null. An unresolved line retains its original measurement and any valid product reference, returns null cost and contributes to `unresolvedCount`. Never substitute a zero price.

## How estimates affect pricing and inventory

A valid estimate with a usable price counts as linked, whether it comes from the current scan or the cache. Use the same resolved amount for recipe cost, retail pricing and order profitability. For an inventory match, use the resolved `baseUnitAmount` in the inventory item's `baseUnit` (never the raw recipe `quantity`) for availability checks and actual deductions, scaled to the number of batches. Supermarket-only lines (`generalPriceId` set, `inventoryItemId` null) participate in recipe cost and retail pricing, not in stock availability checks or deductions. Deduct stock when the normal consumption event occurs. Scanning a recipe alone consumes no stock.

Keep the conversion source and applied factor on the server. Show the original measurement without an estimate label in V1. Users never need to confirm an estimate or enter conversion details.

## How the cache matches a scanned ingredient

Suppose shop A in Israel scans “2 cups of all-purpose flour”. Its product is priced by weight. The server converts the cups to 473.176 ml, then needs to know how many grams that volume of flour weighs. If the cache is empty and Gemini estimates 240 g for the line, the server validates the estimate and saves **grams per milliliter** for future scans.

During extraction, ask Gemini to translate ingredient names into English and normalize clear synonyms. For example, when the recipe context supports it, “plain flour” and “all-purpose flour” can both become `all_purpose_flour`. Keep `almond_flour` distinct. Preserve original names for search and display.

After extraction, the server can use explicit details from a matched inventory or supermarket product to fill gaps. The recipe determines how the ingredient was measured. Reject a product that contradicts the recipe, even when the units already match.

The server looks up the resulting ingredient using three values.

| Lookup field | Example             | Where it comes from                                                                                                                                                                                                                              |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Country      | `IL`                | The server reads `shops.countryCode` for the current shop.                                                                                                                                                                                       |
| Ingredient   | `all_purpose_flour` | Start with the canonical name from Gemini and apply any supported clarification from the product.                                                                                                                                                |
| Preparation  | `standard`          | Gemini describes the ingredient as measured. Use `standard` when no special preparation is specified and no required detail is missing. Include relevant details such as `sifted` for flour, `packed` for sugar or `medium` for a counted onion. |

The server then selects the conversion it needs for that ingredient. In this example the saved value is `240 / 473.176` grams per ml, with `gemini` as its source. Cups, tablespoons and teaspoons all convert to ml using the existing unit definitions, so **one saved value covers all three**. A request for grams per piece needs its own value. Each conversion direction and measurement convention has its own entry and source.

| Next scan                                                               | What the server does                                                                                                               |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Shop B in `IL` scans “1 כף קמח רב תכליתי” (1 tbsp of all-purpose flour) | The same three values match. Multiply 14.7868 ml by the saved grams per ml to get 7.5 g after rounding. Shop B uses its own price. |
| 1 cup of sifted all-purpose flour                                       | Look for `sifted`. The `standard` entry cannot answer this request.                                                                |
| 1 cup of almond flour                                                   | Look for `almond_flour`. It has a different ingredient name.                                                                       |
| 1 cup of sifted flour matched to all-purpose wheat flour                | Look up `all_purpose_flour` with `sifted`. The product supplies the type and the recipe supplies the preparation.                  |
| 1 cup of flour matched to generic flour                                 | The type remains unclear. Leave the conversion unresolved.                                                                         |
| 1 cup of almond flour matched to wheat flour                            | Reject the product match. The recipe explicitly calls for almond flour.                                                            |
| 1 cup of all-purpose flour in a US shop                                 | Search only entries for `US`, even if the recipe text is identical.                                                                |

Match the final key exactly. If Gemini produces different names for the same food, accept a cache miss and potentially separate entries. Defer fuzzy matching and alias consolidation.

Gemini estimates the line before product matching. Ask it to identify the ingredient and preparation assumed for the estimate in that same response. Use the estimate for costing, caching or discrepancy tracking only when those assumptions match the final key. For example, if the product clarifies “flour” as all-purpose flour but the estimate only says “flour”, use an exact all-purpose cache hit without recording a comparison. On a miss, leave the line unresolved. This requires no extra Gemini call. If a required detail remains unclear or a cache miss has no valid estimate, the line stays unresolved. The server continues costing the other lines without asking the user for a conversion.

## Preparation and measurements

During extraction, Gemini generates normalized English descriptions of the form **when measured**. Each distinct preparation gets its own cache entry. These examples illustrate the rule without requiring a list per ingredient.

| Recipe wording           | Preparation | Reason                                 |
| ------------------------ | ----------- | -------------------------------------- |
| 1 cup sifted flour       | `sifted`    | Sift before filling the cup.           |
| 1 cup flour, then sift   | `standard`  | Measure before sifting.                |
| 1 cup chopped almonds    | `chopped`   | The cup holds chopped nuts.            |
| 1 cup almonds, then chop | `standard`  | The cup holds whole nuts.              |
| 1 cup packed brown sugar | `packed`    | Packing affects the weight in the cup. |
| 1 cup cooked rice        | `cooked`    | The rice was cooked before measuring.  |

For an identifiable piece such as `1 onion` or `1 egg`, Gemini may estimate an average weight when size is omitted. Use `standard` for a plain, unsized piece. Preserve any specified size or portion. A large onion has its own entry, as do a garlic clove and a garlic head. If the recipe says only `1 garlic`, the piece itself is unclear. Leave it unresolved. A package of butter with unknown weight also stays unresolved. V1 applies no waste adjustments for peel, shells or bones.

Supply the existing ratios to Gemini in the extraction request and use them for server arithmetic in every country, including imported recipes. One cup is 236.588 ml, one tablespoon is 14.7868 ml and one teaspoon is 4.92892 ml. Country determines which cache to search. All countries use the same ratios in V1.

## Validation and reuse

- Require positive finite source amount, target amount, multiplier and resulting amount. Reject invalid units, inconsistent identities, conflicting equivalents and results outside storage precision or rounding to zero. Apply the multiplier before rounding the final amount to the recipe column's three decimal places. Keep enough factor precision to reproduce the examples below.
- Require an exact match on the measured form, portion and any explicit size. An average-size estimate qualifies only for an identifiable piece with unspecified size. Skip reuse and comparison across different preparations.
- Treat a model value as **estimated** even after numerical checks. Those checks cannot establish physical accuracy. Leave ambiguous conversions unresolved. A single model estimate can be reused across shops in the same country only when the identity and form are sufficiently specified for an exact match. See Q1–Q4 for the reliability tradeoff.
- Store only the match fields, multiplier, source (`gemini` initially), model/version when available, timestamp, reuse status and the two comparison counters in the shared cache. Factors are independent of brand, SKU and price: different brands of the same canonical ingredient and preparation share one entry per country, while meaningful ingredient differences (such as whole wheat flour versus all-purpose flour) remain separate identities. Keep originating line references in shop-private records. Each shop uses its own product match and price. Record whether the line used a fresh estimate or a cache hit. A hit retains the original source. Allow developer/admin soft-invalidation (`status = invalidated`) to exclude a bad factor from future lookups while keeping the record, its `updatedAt` timestamp and its discrepancy history intact; the next scan for that key misses and repopulates a fresh active factor (or a developer may override it directly in the database). Keep prices and recipe text out of the factor key.
- Start empty. Valid factors have no automatic expiration (TTL) and remain active across Gemini model upgrades; newer model estimates are compared through passive discrepancy tracking with their model/version recorded rather than resetting or automatically replacing the cache. Repeated lines, job retries and concurrent scans must produce at most one active factor per key. Reuse the winning eligible record and preserve its provenance. Never silently replace it with a competing estimate. Keep network calls outside database transactions. A failed recipe save must leave no reusable estimate from that attempt.
- Reopening a recipe uses the saved amount and current compatible price. Invalidating a cached factor never automatically recalculates previously saved recipes, and never retroactively modifies completed orders, profit snapshots or past stock deductions. Changing the ingredient, measurement or product unit must invalidate any stale conversion before recosting. Automatic resolution of manual edits is deferred.

## Passive discrepancy tracking

Cache the first valid estimate immediately with `confirmationCount` and `discrepancyCount` at zero. On an exact hit, use the cached factor for costing. When the existing Gemini response also supplies a valid equivalent for that same key, compare both factors in the same base units before rounding. For example, compare grams per ml even when one recipe uses cups and another uses teaspoons. Skip the comparison if the fresh equivalent is missing or invalid. Reopening a recipe never creates an observation.

Calculate `100 * abs(freshFactor - cachedFactor) / cachedFactor`. The configurable tolerance defaults to **15%**.

- At or below tolerance, increment `confirmationCount`. Agreement measures consistency and cannot establish accuracy.
- Above tolerance, increment `discrepancyCount`, append one row to a dedicated **conversion discrepancies table** and emit a structured server log after commit. Store the factor ID, both factor values, source and target base units, percentage difference, tolerance used, fresh model/version when available and observation timestamp. The factor ID identifies the country and ingredient. Exclude shop identifiers, recipe text, line references and prices from shared history and logs.

Count each compared scan line once, including when concurrent inserts race and one scan reuses the winning factor. Save counters and history atomically with the recipe. Retries must never double-count a line. Even repeated discrepancies leave the cached value active for this scan and future scans. Automatic suspension and correction are deferred. No extra Gemini call or user action is required.

## Failure handling and observability

- **Complete Gemini extraction failure:** Follow the existing recipe processing job failure path.
- **Missing or invalid optional conversion fields:** Save the recipe normally; compatible lines still cost deterministically, and only affected incompatible lines remain unresolved (`linked = false`, `lineCost = null`).
- **Conversion cache database error:** Because the cache lives in PostgreSQL and participates in the recipe save transaction, roll back the transaction and follow the existing job retry/failure path. V1 has no separate cache-bypass mode.
- **Structured logs:** Emit structured server logs for conversion outcomes (`hit`, `miss`, `discrepancy`, `unresolved`), excluding shop identifiers, recipe text, line references and prices from shared discrepancy logs. Formal accuracy/latency/cost SLAs and monitoring dashboards are deferred.

## Worked example and success criteria

Use a synthetic fixture of 2 cups of all-purpose flour, 240 g estimated for the line, and a package priced at ₪10 per 1,000 g. Existing arithmetic yields 473.176 ml. Store `240 / 473.176` g per ml. The cost is `240 × 0.01 = ₪2.40`. These values are test inputs, never application constants.

| Case                                            | Observable result                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First scan with empty cache                     | Both inventory and supermarket fixtures independently return 240 g, ₪2.40 and `linked=true`. One estimated factor exists per country-specific key. Original 2 cups survive reload.                                                                                                                                                                                                                                                                                    |
| Same shop and form, next scan without estimates | 1 cup, 1 tbsp and 1 tsp reuse that factor and yield 120 g, 7.5 g and 2.5 g respectively after rounding. Costs are ₪1.20, ₪0.075 and ₪0.025.                                                                                                                                                                                                                                                                                                                           |
| Same key across shops and countries             | Shop A in `IL` caches 120 g per cup. Shop B in `IL` with a price of ₪15/kg and no estimate reuses the factor and calculates a cost of ₪1.80 per cup. Shop B receives no data about shop A. A shop in `US` misses and can independently cache its own factor.                                                                                                                                                                                                          |
| Passive comparison at a configured 15%          | With 120 g per cup cached, a fresh 138 g per cup increments only confirmations. A fresh 200 g per cup differs by 66.67%, increments discrepancies once and produces one history row and a log. Both scans cost one cup at 120 g, or ₪1.20 at ₪10/kg. A missing or invalid fresh estimate changes neither counter.                                                                                                                                                     |
| Discrepancy retries and rollback                | Retrying the same committed line leaves one observation. A failed save leaves no counter change or history row and emits no committed discrepancy log.                                                                                                                                                                                                                                                                                                                |
| Compatible units                                | 1 kg against grams yields 1,000 g. 1 tbsp against ml uses 14.7868 ml before storage rounding. No ingredient factor is read or written.                                                                                                                                                                                                                                                                                                                                |
| Language and form                               | Hebrew and English lines with the same explicit identity and form reuse a factor. Sifted flour and almond flour each miss. Different canonical names miss even when similar.                                                                                                                                                                                                                                                                                          |
| Product clarification                           | Sifted flour matched to all-purpose flour can reuse only the sifted all-purpose factor. A generic estimate adds no observation on a hit and creates no factor on a miss. An estimate explicitly assuming sifted all-purpose flour can populate the missing factor. Generic flour matched to generic flour stays unresolved. Reject wheat flour for almond flour even when both use grams.                                                                             |
| Measurement order                               | A cached factor for chopped almonds misses for almonds chopped after measuring. Sifted flour and flour sifted afterward also use separate entries.                                                                                                                                                                                                                                                                                                                    |
| Piece identity and size                         | With valid evidence, an unsized onion uses an average. A large onion misses that entry. Garlic heads and cloves use distinct factors. Ambiguous garlic and an unknown-size butter package stay unlinked.                                                                                                                                                                                                                                                              |
| Measurement convention                          | Extraction and server arithmetic use the same cup, tbsp and tsp ratios in IL and US. Each country populates its own cache.                                                                                                                                                                                                                                                                                                                                            |
| Count and reverse direction                     | A fixture of 2 medium onions estimated at 220 g yields 110 g per matching piece. A separate 90 g to 100 ml fixture yields 100 ml. A missing portion basis stays unresolved.                                                                                                                                                                                                                                                                                           |
| Invalid or absent evidence                      | Missing price, missing estimate on miss, zero, negative, non-finite, unknown measure or conflicting identity leaves that line unlinked. Valid siblings retain their costs. The recipe reports incomplete cost and null retail price.                                                                                                                                                                                                                                  |
| Retry, conflict and rollback                    | Retrying or racing identical keys across shops in one country produces one active factor. Losing writes use the winning value. Rollback leaves no orphaned cache entry. Soft-invalidated entries miss and keep their history intact, allowing the next scan to cache a fresh active factor without altering previously saved recipes, completed orders or past stock deductions.                                                                                      |
| Brand independence and model upgrades           | Different brands or SKUs of the same ingredient and preparation reuse one factor in the same country, while whole wheat flour misses all-purpose flour. Cached factors do not expire automatically and stay active after a Gemini model upgrade; a disagreeing estimate from a newer model logs the new model/version in discrepancy history without replacing the cached factor.                                                                                     |
| Later reads and edits                           | A compatible price change recalculates cost on read from the saved `baseUnitAmount` without another model request. Changing ingredient, measurement or relinking to a different base unit clears stale converted values so old grams are never paired with a new unit. An inventory match with missing cost or failed conversion stays unresolved without supermarket fallback; a failed top-ranked supermarket match stays unresolved without lower-ranked fallback. |
| Stock consistency                               | With 200 g in inventory and a 240 g requirement, the batch fails the stock check (comparing resolved `baseUnitAmount`, not raw `2` cups). With 500 g available, consuming two batches deducts 480 g and leaves 20 g. Supermarket-only lines do not participate in stock checks or deductions. The recipe still displays 2 cups per batch.                                                                                                                             |
| Pricing and profit                              | For fresh and cached estimates, the 240 g line contributes ₪2.40 per batch to recipe cost, retail price calculations and order cost for profitability.                                                                                                                                                                                                                                                                                                                |
| Failure handling and logs                       | Complete Gemini failure follows the existing job failure path. Missing or invalid optional conversion fields still save and cost compatible sibling lines normally. A cache DB error rolls back the recipe transaction without partial state. Structured server logs record conversion outcomes (`hit`, `miss`, `discrepancy`, `unresolved`) without leaking shop data.                                                                                               |

## Project structure and technology

Run from `Neuton-Back`. The package declares Node.js ≥20, TypeScript ^5.7.2, NestJS ^12.2.0, `@google/genai` ^1.0.0, PostgreSQL with `pg` ^8.13.1 and Drizzle ORM ^0.38.3.

| Location                                                                   | Responsibility                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `src/lib/gemini.ts`                                                        | Recipe prompt, structured extraction and parsing            |
| `src/lib/recipeConversion.ts`, `src/lib/supermarket/conversion.ts`         | Recipe validation and existing unit ratios                  |
| `src/lib/recipeInventory.ts`, `src/lib/recipePriceFallback.ts`             | Inventory and supermarket matching                          |
| `src/modules/processing/`                                                  | Scan orchestration and transactional recipe save            |
| `src/db/schema/`, `drizzle/`                                               | Persisted quantities, provenance and cache constraints      |
| `src/lib/recipeCostQuery.ts`, `src/lib/pricing.ts`, `src/modules/recipes/` | Compatible prices, costs, stock checks and recipe responses |
| `scripts/`, `scripts/support/`, `docs/`                                    | Tests, fixtures and feature documents                       |

## Commands

```sh
npm run dev
npm run typecheck
npm run typecheck:test
npm run build
npm test
npm run test:postgres -- scripts/recipe-pricing-sync.integration.test.ts scripts/recipe-pricing-dependencies.integration.test.ts
npm run verify
```

`verify` runs both type checks, tests and build. The backend has no standalone lint script.

## Code style

Follow the typed functions, camelCase names, single quotes, early returns and explicit nullable values in `src/lib/recipeConversion.ts`. Existing example below.

```ts
const unresolved = { ...ingredient, baseUnit: null, baseUnitAmount: null };
const { quantity, rawSrcUnit } = ingredient;
if (quantity === null || !Number.isFinite(quantity) || quantity <= 0 || !rawSrcUnit?.trim()) {
  return unresolved;
}
```

## Testing strategy

The disposable PostgreSQL suite in [recipe-conversion.integration.test.ts](../scripts/recipe-conversion.integration.test.ts) maps the worked example to six end-to-end scenarios.

| Scenario                                | Success criteria exercised                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh inventory and supermarket scans   | First scan, subsequent cup and spoon measures, Hebrew and English reuse, independent IL and US factors, brand independence, retail pricing, order profit, and stock consumption |
| Concurrent scans in two IL shops        | One active factor, isolation of shop data, one observation for the losing estimate, redelivery, and soft invalidation                                                           |
| Boundary comparison and worker failures | Inclusive 15% tolerance, model upgrades, reuse of an aged factor, invalid estimates, rollback of new factors and observations, sanitized logs, and terminal failure             |
| Product clarification and preparation   | Generic versus specific estimates and products, same-unit contradictions, distinct flour types, and sifting or chopping before and after measurement                            |
| Piece sizes and compatible units        | Onion sizes, garlic portions, unknown packages, reverse weight-to-volume estimates, deterministic compatible units, and invalid lines alongside priced siblings                 |
| Price refresh and recipe edits          | Sync revision after a compatible price refresh, recosting without extraction, clearing stale provenance on edits, and strict inventory and supermarket matching                 |

The schema, pricing sync, pricing dependency, and order-transition suites also verify the behavior at their respective boundaries. The conversion unit suite verifies the exact pre-rounding volume ratios, and the worker suite verifies that compatible units bypass cache reads.

Use the Node test runner via `tsx` in `scripts/*.test.ts`. Cover every success-criteria row. Unit tests exercise parsing, unit math, multilingual identities, exact matching, product clarification, conflicting products, estimate eligibility after clarification, preparation order, average and explicit piece sizes, ambiguous portions, prompt and server ratio consistency, cross-measure comparisons, tolerance boundaries, precision and invalid inputs. Use deterministic Gemini and supermarket fixtures. PostgreSQL integration tests exercise scan through save and read, same-country reuse, brand-independent reuse, country isolation, shop data privacy, concurrent writes, discrepancy history across model versions without TTL expiry, retry deduplication, rollback, price changes, retail pricing, order profitability, stock checks and actual deductions for fresh and cached estimates. Use fresh fixtures. Verify that a new scan with compatible units uses deterministic arithmetic and bypasses the conversion cache. Run the full verification command and the PostgreSQL suites covering these paths before merging.

## Boundaries

- **Always** preserve source measurements, same-country reuse, country isolation, shop data privacy, price precedence and traceable estimates. Validate external values before use.
- **Ask first** before expanding reuse across countries, changing public response contracts, adding provider dependencies or applying production migrations.
- **Never** require user-entered conversion factors, hardcode ingredient tables, assume universal density, describe model estimates as verified or charge the entire package for a partial measure.

## Deferred for future releases

The following capabilities are explicitly out of scope for V1 (see [Decisions and deferred work](recipe-conversion-decisions.md#deferred-actions) for rationale):

- Third-party food measurement provider lookup (e.g., USDA FoodData Central) and cross-provider precedence rules.
- Automatic factor suspension, TTL expiration, revalidation, model-upgrade replacement and consensus correction.
- Semantic matching, embeddings and automatic alias consolidation.
- Country-specific cup/spoon conventions, brand/SKU-specific factors, waste/edible-portion adjustments and unknown package-size resolution.
- Automatic re-conversion on manual recipe edits, retroactive recalculation of previously saved recipes, admin/shop-owner correction UI, impact reporting and full operator audit logs.
- Client-facing estimate indicators, formal ground-truth benchmarking, accuracy/latency/spend SLAs and monitoring dashboards.

## Open questions

None for V1. All design questions (Q1–Q8 and the configurable 15% discrepancy tolerance) are resolved in [Decisions and deferred work](recipe-conversion-decisions.md). Ready for final spec approval before technical planning.
