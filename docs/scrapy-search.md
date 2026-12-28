# Scrapy search configuration

Set the following in the API and processing worker environments.

| Variable                | Value                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `SCRAPY_API_BASE_URL`   | HTTPS origin of the country-scoped Scrapy API. Local development can use `http://localhost:3000`. |
| `SCRAPY_API_KEY`        | Secret reference containing the full Scrapy developer key.                                        |
| `SCRAPY_API_TIMEOUT_MS` | Optional request timeout in milliseconds. Defaults to 5000.                                       |

Every shop requires a two-letter uppercase `countryCode` (`shops.country_code NOT NULL`), collected during shop creation. Receipt enrichment, recipe ingredient fallback pricing, and recipe-editor barcode lookup send authenticated requests scoped to the active shop's saved country.

Supermarket catalog prices in `general_prices` are keyed by `(country_code, raw_material_name, sku)` with `shop_id IS NULL`. Manual product prices created from the recipe editor are scoped to `shop_id` with `country_code IS NULL` so manual entries link within their owning shop and catalog offers never cross countries.

## Verification

1. Confirm Scrapy has enabled the intended countries. Use the deployed secret reference to verify a name search with `alternativeQuery` and an exact SKU search, and check that returned rows match the requested `countryCode`.
2. Verify receipt extraction, recipe ingredient fallback pricing, manual product creation, and editor barcode lookup. Check `supermarket_search_failed` events for upstream status, code, request ID, and retry timing.
