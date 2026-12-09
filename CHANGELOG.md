# Changelog

## Unreleased

### Added
- Fresh PostgreSQL baseline schema (`drizzle/0000_baseline.sql`) covering identity, shops, recipes, receipts, inventory, manual orders, payments, finished stock, document sync, and billing.
- Shop creation requires a two-letter country code (`countryCode`) for authenticated, country-scoped Scrapy searches, while manual product prices stay scoped to their owning shop.
- Order creation checks selected availability and reviewed prices atomically before allocating an invoice and saves required delivery dates, line recipe names, line costing completeness, and exact order profit snapshots.
- Recipe list, detail, and sync downloads expose complete or partial order pricing (`orderPricing` and `orderPricingError`), refreshed automatically through dependency triggers and cursor sync.
- Versioned `POST /api/v1/recipes/:id/archive` endpoint for idempotent recipe archival and quota release.

### Changed
- Require an explicit non-pooled `DIRECT_DATABASE_URL` for database migrations, Drizzle CLI commands, and the live-sync `LISTEN` connection.
- Queued sync mutations to existing documents require complete `X-Sync-Id`, `X-Sync-Version`, and `X-Sync-Base-Version` headers.
- Partial-cost sales retain revenue and known production costs while contributing zero profit across saved-order reads and dashboard reporting.
- Order creation and shop settings use the final delivery fee and shop `deliveryBaseFee` without distance or per-kilometre rate fields.

### Fixed
- Order creation rejects delivery dates before the order date in the shop's timezone.
- Recipes with invalid yield report a pricing-data error without manufacturing a price or preventing other catalog recipes from loading.

### Removed
- Pre-alpha backward-compatibility shims, historical SQL upgrade migrations, manual migration ledger reconciliation, comparison-based document sync, order upload and product upload aliases, billing rollout activation tooling, login password-hash upgrade tools, order `DELETE` and soft-delete columns, and retired receipt, recipe `DELETE`, inventory CRUD, order picker, quote, and delivery-preview routes.
