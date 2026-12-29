# Parallel Scrapy row searches checklist

[Implementation plan](plan.md) · [Specification](../docs/spec/SPEC-parallel-scrapy-row-search.md)

Run commands from `Neuton-Back`. The PostgreSQL runner creates its own database.

## 1. Prove receipt rows advance independently

**Dependencies** — None. **Scope** — Small, one file.

**File** — `scripts/product-search.test.ts`.

- [x] Start 15 SKU lookups with controlled promises. Reject one and observe its exact-name request while the other 14 remain pending. Repeat with an empty SKU result.
- [x] Verify that SKU and exact-name hits suppress later requests. A remaining miss reaches scored search with the expected alternative phrase and candidate order.
- [x] Resolve rows out of order and assert original row order, SKU flags and per-row matches. Bound the test so a regression fails clearly.

**Verify** — Run `npx --no-install tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/product-search.test.ts` against the current receipt implementation.

## 2. Start independent recipe lookups together

**Dependencies** — None. **Scope** — Medium, three files.

**Files** — `src/lib/recipePriceFallback.ts`, `scripts/recipe-price-fallback.test.ts`, `scripts/worker.test.ts`.

- [x] Add a controlled test that fails on sequential dispatch. All distinct eligible lookups must start before any is released. Cover empty input, both link types, blanks and normalized duplicates.
- [x] Collect first eligible phrases by normalized key and run the lookups concurrently. Keep existing ranking, tie-breaking and validation. Isolate failures by key, including duplicates of failed queries.
- [x] Complete requests out of order. Verify correct line associations, shared saved IDs, unresolved lines for unusable prices, and sorted writes after all searches settle.

**Verify** — Run `npm run test:postgres -- scripts/recipe-price-fallback.test.ts scripts/worker.test.ts scripts/product-search.test.ts scripts/scrapy-api.test.ts`. Confirm the new overlap test passes and existing behavior checks stay green.

## 3. Verify the implementation

- [x] Run the focused PostgreSQL tests, `npm run lint`, and `npm run verify`.
- [x] Review the implementation diff against the specification.
