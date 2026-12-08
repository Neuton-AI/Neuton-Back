# Scrapy search configuration

Set the following in the API and processing worker environments.

| Variable | Value |
| --- | --- |
| `SCRAPY_API_BASE_URL` | HTTPS origin of the country-scoped Scrapy API. Local development can use `http://localhost:3000`. |
| `SCRAPY_API_KEY` | Secret reference containing the full Scrapy developer key. |
| `SCRAPY_API_TIMEOUT_MS` | Optional request timeout in milliseconds. Defaults to 5000. |

Users enter a two-letter country code when creating a shop. Receipt enrichment, recipe ingredient pricing, and barcode lookup use the saved shop country. New Scrapy recipe prices are keyed by country, material name, and SKU. Historical and manually entered prices keep their original IDs.

## Cutover

1. Confirm Scrapy has enabled the intended countries. Use the deployed secret reference to verify a name search with `alternativeQuery` and an exact SKU search. Check that the returned rows match the requested country.
2. Verify and populate the country for existing shops that need Scrapy. Shops with a blank country can still review receipts and recipes, but Scrapy enrichment and barcode pricing need a saved country.
3. Coordinate migrations `0057` and `0058` with the Neuton API, worker, and shop creation form. Migration `0058` replaces the original price uniqueness index, which the old worker and barcode API used as their upsert target.
4. Verify receipt extraction, recipe ingredient pricing, and editor barcode lookup. Check `supermarket_search_failed` events for upstream status, code, request ID and retry timing.


## Migration history

The order migrations previously published as `0057_retire_order_upload_storage.sql` and
`0058_require_order_financial_snapshots.sql` retain their SQL and are now numbered `0059`
and `0060`. The migration runner matches their original ledger names and verifies the same
checksum, so existing databases skip them and fresh databases run them under the new names.
