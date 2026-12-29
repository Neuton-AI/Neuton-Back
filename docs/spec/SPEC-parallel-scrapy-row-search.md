# Spec for parallel Scrapy row searches

## Objective

Reduce the time shop staff spend waiting for uploaded recipes and receipts to be ready for review. Send independent row lookups concurrently through the existing country-scoped Scrapy `GET /v1/search` endpoint. For the same extracted rows and Scrapy responses, preserve the selected matches, row order, and review behavior.

## Existing behavior and assumptions

- Recipe fallback pricing currently awaits each eligible ingredient query before starting the next. This is where the change should reduce search time.
- Receipt enrichment already runs rows concurrently. Its existing behavior is the baseline to cover with regression tests.
- Scrapy capacity for the expected burst has been confirmed through existing Scrapy-side load testing. Neuton's verification uses controlled responses to check request overlap and saved results.

## Requirements

### Recipe ingredient pricing

1. Resolve existing inventory links before preparing Scrapy lookups. Skip ingredients that already have an inventory item or general price and names that normalize to an empty key.
2. Send one request per distinct normalized name within the recipe. Use the first eligible occurrence's trimmed full ingredient name as the query. Share its outcome across eligible duplicates, including a miss or request failure.
3. Start all independent recipe searches without waiting for another result. Associate each result with its original normalized name, regardless of response order.
4. Keep the existing country, ranking, tie-breaking, and price validation. A failed, missing, or unusable match leaves that ingredient unresolved while the other ingredients finish normally.
5. Complete the searches before the write transaction. Preserve the existing sorted price upserts, ingredient order, and recipe save behavior.

### Receipt enrichment

1. Keep distinct rows in flight concurrently and return them in extraction order, even when their lookups finish in a different order.
2. Within each row, try the exact SKU when present, then the exact name, then the scored name search. Start the next stage only after the preceding applicable stage settles without a qualifying match. A lookup error follows the existing no-match path for that row.
3. Keep the existing query text, scored-search alternative phrase, candidate order and limit, and SKU enrichment flag. A successful earlier stage suppresses the later requests for that row.

The extracted row supplies the inputs for all three searches. The dependency is the preceding result, which determines whether the next request is needed. Starting all stages together could preserve match priority when choosing a result, but it would also send name searches for rows that match earlier. This spec preserves conditional dispatch.

`Promise.all` waits for one promise per receipt row. Each row promise covers the complete lookup sequence, including any fallbacks. Inside that promise, a row handles a search rejection as soon as it occurs and continues to the next applicable lookup. An empty result also advances the row. The other rows keep running while this happens.

For example, 15 rows start SKU lookups together. One lookup fails at 1 second, so that row starts its exact-name fallback immediately. If that fallback matches at 2 seconds and the other 14 rows finish at 3 seconds, `Promise.all` returns all 15 results in extraction order at 3 seconds.

## Tech stack and project structure

Neuton-Back uses Node.js 20 or newer, TypeScript, a BullMQ processing worker, and the existing Scrapy client built on `fetch`. Tests use the Node test runner via `tsx`.

| Path | Responsibility |
| --- | --- |
| `src/modules/processing/processing.service.ts` | Runs extraction and enrichment before preparing the save |
| `src/lib/recipePriceFallback.ts` | Determines recipe search eligibility, selects a fallback price, and persists prepared matches |
| `src/lib/supermarket/product-search.ts` | Runs receipt enrichment and supplies country-scoped search |
| `src/lib/supermarket/scrapy-api.ts` | Defines the single-query Scrapy client and `ProductSearch` type |
| `scripts/recipe-price-fallback.test.ts`, `scripts/product-search.test.ts`, `scripts/worker.test.ts` | Exercise recipe, receipt, and worker behavior |

## Commands

Run from `Neuton-Back`.

| Purpose | Command |
| --- | --- |
| Run focused tests | `npx --no-install tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/recipe-price-fallback.test.ts scripts/product-search.test.ts scripts/scrapy-api.test.ts scripts/worker.test.ts` |
| Run PostgreSQL coverage for recipe pricing | `npm run test:postgres -- scripts/recipe-price-fallback.test.ts` |
| Run backend verification | `npm run verify` |
| Run lint | `npm run lint` |
| Build the backend | `npm run build` |
| Start the API and worker locally in separate terminals | `npm run dev` and `npm run dev:worker` |

## Code style

Use the existing `ProductSearch` type and inject search functions in tests. Keep names tied to the ingredient, query, or receipt row they describe. Follow the existing TypeScript formatting and keep lookup order visible in the code. The receipt code already expresses the scored fallback this way.

```ts
if (!itemEnrichment.length) {
  itemEnrichment = await getScoredEnrichment(
    item.rawName,
    item.rawMaterialName,
    availableSearch,
  );
}
```

## Testing strategy and success criteria

Use controllable search promises to verify concurrency without relying on wall-clock thresholds in automated tests.

- **Recipe overlap** — Hold all responses for a recipe with several distinct eligible names. Each query starts before any result is released. Linked or blank rows add zero requests, and normalized duplicates add zero requests beyond their first eligible occurrence.
- **Recipe result parity** — Finish searches out of order with a match, a miss, and a rejection. Successful matches attach to the correct ingredients, failed or missing prices remain unresolved, and existing ranking, price validation, and saves still pass.
- **Receipt overlap and fallback** — Hold one row's SKU lookup pending and reject another row's SKU lookup. Verify that the failed row starts its exact-name fallback while the first SKU lookup is still pending. Also verify that misses advance only the affected row, a SKU or exact-name hit suppresses later stages, and out-of-order completions return rows in extraction order.
- **Worker integration** — Exercise the existing extraction entry points with mocked Scrapy responses. Verify that recipes still save with the expected price links and receipts still reach review with matched and unmatched rows. Run the existing PostgreSQL recipe pricing tests for persisted links and upserts.

## Boundaries

- **Always** — Reuse the current single-query endpoint, per-request timeout, and existing processing and error handling. Keep external requests outside the database write transaction.
- **Ask first** — Expand scope to a new request or worker-wide throttling policy, new infrastructure, or a new production latency target if verification surfaces a need.
- **Out of scope** — A batch endpoint, Scrapy server or ranking changes, new retries or caching, frontend changes, and database schema changes.

## Open questions

No open product questions for this scope.
