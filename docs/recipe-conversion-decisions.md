# Recipe conversion open questions and deferred work

Companion to the [initial specification](recipe-conversion-spec.md). All V1 design decisions (Q1–Q8) are confirmed. The examples use synthetic quantities.

**Confirmed scope.** All pre-alpha data is disposable. The first release assumes a fresh database and requires no backward compatibility or backfills.

## Decisions for the first release

### Q1. What if Gemini gives a plausible but wrong weight? (C1 decided)

Suppose the correct fixture is 120 g per cup and Gemini returns 200 g. At ₪10/kg the line costs ₪2.00 instead of ₪1.20. Both weights pass a positive-number check. Reusing that factor repeats the error on later scans and can distort margins and inventory.

**Decided.** Use C1 with a dedicated discrepancy history table. Share the first valid factor immediately within the country. Compare later valid Gemini estimates for the same key using the existing extraction response. Count agreements and discrepancies separately. For each discrepancy, save both normalized values and their difference and emit a structured server log. Continue costing with the cached value even after repeated disagreements. See [passive discrepancy tracking](recipe-conversion-spec.md#passive-discrepancy-tracking) for the comparison rules and history fields.

**Decided tolerance.** Flag differences greater than **15%** relative to the cached factor (configurable default). Agreement from the same model can repeat a systematic error.

### Q2. How should estimates affect the user and the business? (Decided)

**Decided.** A fresh or cached estimate with a usable price counts as linked. Use the resolved amount for recipe cost, retail pricing, order profitability, stock availability and actual inventory deductions. Keep conversion provenance server-side. V1 requires no user confirmation or manual conversion input and defers client-facing estimate labels.

If conversion fails, return the line unlinked with null cost. Keep the other resolved costs, mark recipe costing incomplete and return a null retail price.

### Q3. How do we know two names describe the same ingredient? (Decided)

**Decided.** In the existing extraction request, ask Gemini to translate names, normalize clear synonyms to one English identity and preserve meaningful distinctions. Keep original names for search and display. The server requires an exact match on the final key. Accept duplicate entries when names diverge. Defer semantic matching and alias consolidation.

A matched inventory or supermarket product can clarify a generic ingredient. For example, “sifted flour” paired with all-purpose wheat flour becomes `all_purpose_flour` with `sifted` preparation. Reject contradictory products and leave ambiguous conversions unresolved. A fresh estimate must describe the final ingredient and preparation to qualify for use or comparison. See [cache matching examples](recipe-conversion-spec.md#how-the-cache-matches-a-scanned-ingredient).

### Q4. Which preparation and measurement details matter? (Decided)

Gemini generates normalized English descriptors for the form at measurement. Cache each preparation separately. For example, measure sifted flour under `sifted` and flour sifted afterward under `standard`.

Allow average weights for identifiable pieces with unspecified size, such as one onion. Preserve explicit sizes and distinct portions such as a garlic head or clove. Leave ambiguous pieces and unknown-size packages unresolved. Defer waste adjustments.

Give Gemini the same ratios the server uses in every country, including for imported recipes. One cup is 236.588 ml, one tablespoon is 14.7868 ml and one teaspoon is 4.92892 ml. Keep cache entries separate by country. See [preparation and measurements](recipe-conversion-spec.md#preparation-and-measurements).

### Q5. How should we handle conflicting or stale factors within a country? (Decided)

**Decided.** All shops with the same `shops.countryCode` share a global conversion cache for that country. Lookups and writes use the country code from the server. Each shop keeps its own recipe text, line references, inventory and prices private.

- **Brands and SKUs:** Ignore brands and SKUs in V1. Different brands of the same canonical ingredient and preparation reuse one factor per country; meaningful product differences (such as whole wheat flour versus all-purpose flour) keep separate canonical identities.
- **Expiration (TTL):** No automatic expiration in V1. Keep valid factors active indefinitely while continuing to collect confirmations and discrepancies. Allow administrative invalidation when needed; defer automatic TTL and revalidation policies.
- **Gemini model upgrades:** Keep the existing cache across model upgrades without resetting it. Record the model/version on cached factors and discrepancy rows, and continue passive discrepancy tracking across model versions. Defer automatic replacement of existing factors.

### Q6. How do we correct an error after reuse? (Decided)

**Decided.**

- **Revoking and replacing:** Soft-invalidate a bad cached factor (`status = invalidated`) rather than deleting it, preserving provenance and discrepancy history. Once invalidated, future lookups treat that key as a cache miss so the next scan can populate a fresh active factor (or a developer can insert/update a corrected factor directly in the database).
- **Previously saved recipes:** Preserve each saved recipe line's applied quantity and conversion provenance. Do not automatically recalculate previously saved recipes in V1.
- **Historical records:** Never retroactively modify completed orders, profit snapshots or past stock deductions; treat them as immutable.
- **Triggering and auditing:** Developer/admin database action only in V1, tracked via `status` and `updatedAt`. Defer admin UI, shop-owner correction endpoints, impact reporting and full operator audit logs.

### Q7. What happens when product matching or pricing changes? (Decided)

**Decided.**

- **Inventory precedence:** Keep strict shop inventory precedence. If a line matches an inventory item with a missing cost or failed conversion, leave it unresolved without falling back to supermarket prices.
- **Supermarket ranking:** Evaluate only the single top-ranked supermarket product (`selectFallbackProduct`). Do not cascade to lower-ranked matches if the top match fails conversion or contradicts the recipe.
- **Price vs. structural changes:** Automatically recalculate compatible same-unit price changes on read from the saved `baseUnitAmount` with no new Gemini call or cache lookup. When a user changes the ingredient, measurement or relinks to a product with a different base unit (or a supplier changes the selling base unit), invalidate stale converted values so old amounts are never mixed with a new unit. Automatic re-conversion on manual edits is deferred.
- **Stock availability and deductions:** Supermarket-only lines (`generalPriceId` set, `inventoryItemId` null) contribute only to cost and retail pricing, never to stock checks or deductions. Inventory-matched lines compare and deduct using the resolved `baseUnitAmount` in the inventory item's `baseUnit`, never the raw recipe `quantity`.

### Q8. How do we evaluate quality, cost and availability? (Decided)

**Decided.**

- **Failure and outage behavior:**
  - Complete Gemini extraction failure follows the existing recipe processing job failure path.
  - Missing or invalid optional conversion fields still allow the recipe to save and cost compatible lines deterministically; only affected incompatible lines remain unresolved.
  - Conversion cache database errors roll back the recipe save transaction and follow the existing job retry/failure path (no separate cache-bypass mode in V1).
- **Evaluation and observability:** Verify V1 with deterministic English and Hebrew synthetic test fixtures covering every acceptance-criteria row, and emit structured server logs for conversion outcomes (`hit`, `miss`, `discrepancy`, `unresolved`). Defer formal ground-truth benchmarking, accuracy sampling pipelines, latency/spend SLAs and monitoring dashboards until real scan and discrepancy data are collected.
- **Discrepancy tolerance:** Confirm **15%** as the configurable default tolerance for Q1 discrepancy flagging.

## Deferred actions

| Work                                                       | Decision or evidence needed before adding it                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| USDA FoodData Central or another food measurement provider | Evaluate coverage of local ingredients, portion definitions, stable identifiers, data reuse terms, credentials, quotas, latency and cost. Verify real records against reference recipes. Place lookup after an eligible cache miss and before consuming a Gemini estimate. Define timeout and failure fallback. |
| Automatic suspension, expiration and correction            | Review the discrepancy history before defining suspension, recovery, TTL/revalidation, model-upgrade replacement or consensus rules.                                                                                                                                                                            |
| Source precedence and independent validation               | Decide how provider observations, package data and estimates compete. Establish cross-provider thresholds, freshness and promotion rules. Keep provenance when a better source supersedes an estimate.                                                                                                          |
| Automatic alias discovery                                  | Evaluate stable IDs, multilingual aliases, semantic candidate retrieval and match validation. Measure false merges before enabling approximate matches.                                                                                                                                                         |
| Additional measurement coverage                            | Evaluate country-specific cup and spoon conventions, heaped spoons, additional named portions, package sizes, yield and waste adjustments, product-specific overrides and multi-step conversions. Require evidence for each new interpretation.                                                                 |
| Correction after reuse                                     | Design admin revocation UI, impact reporting, operator audit logs and automatic re-resolution after manual edits. Completed orders and historical stock deductions remain immutable.                                                                                                                            |
| Client feedback and operational monitoring                 | Evaluate estimate indicators, correction reporting without manual conversion entry, accuracy sampling, hit rates, error trends, latency and provider spend.                                                                                                                                                     |

The initial release can run with an empty cache and the existing Gemini extraction request. Third-party **measurement** lookup is deferred. Existing supermarket **price** search remains part of the scan flow.
