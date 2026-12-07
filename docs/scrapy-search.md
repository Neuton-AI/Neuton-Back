# Scrapy search configuration

Set the following in the API and processing worker environments.

| Variable | Value |
| --- | --- |
| `SCRAPY_API_BASE_URL` | HTTPS origin of the country-scoped Scrapy API. Local development can use `http://localhost:3000`. |
| `SCRAPY_API_KEY` | Secret reference containing the full Scrapy developer key. |
| `SCRAPY_SEARCH_COUNTRY` | Two ASCII letters. Set `IL` for the existing Israeli price store. |
| `SCRAPY_API_TIMEOUT_MS` | Optional request timeout in milliseconds. Defaults to 5000. |

Keep one market for the API, worker, and their shared price store.
