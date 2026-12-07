# Scrapy search configuration

Set the following in the API and processing worker environments.

| Variable | Value |
| --- | --- |
| `SCRAPY_API_BASE_URL` | HTTPS origin of the country-scoped Scrapy API. Local development can use `http://localhost:3000`. |
| `SCRAPY_API_KEY` | Secret reference containing the full Scrapy developer key. |
| `SCRAPY_SEARCH_COUNTRY` | Two ASCII letters. Set `IL` for the existing Israeli price store. |
| `SCRAPY_API_TIMEOUT_MS` | Optional request timeout in milliseconds. Defaults to 5000. |

Keep one market for the API, worker, and their shared price store.

## Cutover

1. Confirm Scrapy has reconciled its catalog and vectors and enabled the market binding for `IL`. From the release environment, use the deployed secret reference to verify a name search with `alternativeQuery` and an exact SKU search. Check that returned rows have `countryCode: "IL"`, and distinguish a valid empty response from a service failure.
2. Configure both Neuton processes before activation. Coordinate their rollout with the Scrapy server so both processes use the country-scoped contract at the switch. The new client sends `country` and omits `limitPerChain`.
3. After activation, verify receipt extraction, recipe ingredient pricing, and editor barcode lookup. Check `supermarket_search_failed` events for upstream status, code, request ID and retry timing.
4. Record the compatible market-scoped Neuton and Scrapy revisions for recovery before activation. Roll back to that compatible pair if needed. If a pair is unavailable, resolve recovery with the release owner before switching traffic.
