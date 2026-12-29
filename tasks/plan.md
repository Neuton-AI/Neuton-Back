# Parallel Scrapy row searches

[Specification](../docs/spec/SPEC-parallel-scrapy-row-search.md) · [Implementation checklist](todo.md)

## Outcome

Reduce the wait for recipe pricing by starting all distinct eligible ingredient searches together. Receipt rows already run concurrently. Protect their independent fallback behavior with a regression test.

## Implementation sequence

| Step | Deliverable | Depends on |
| --- | --- | --- |
| 1 | Receipt test for immediate fallback while another SKU is pending | None |
| 2 | Concurrent recipe pricing with deterministic tests | None |
| 3 | Focused PostgreSQL and backend verification | 1 and 2 |

## Search behavior

### Recipe pricing

Keep inventory resolution in the processing service. In `prepareRecipeFallbackPrices`, collect eligible queries in extraction order before starting network calls. Skip inventory links, general price links, and empty normalized names. For each normalized key, keep the first eligible trimmed phrase. This prevents duplicates from issuing requests while an earlier lookup is pending.

Start one asynchronous operation per key through the existing country-scoped search function. Each operation returns its key and normalized price or null. Keep product selection, validation, and failure handling local to that operation. Await the operations together and build the prepared map in input order. The existing save path can then reuse each price across duplicate lines and perform sorted upserts inside the transaction.

### Receipt enrichment

Keep one promise per row in `enrichReciptItems`. A row handles a rejected lookup or a miss immediately and advances from SKU to exact name to scored name as needed. An earlier hit ends that row's search. Prove this with controlled promises that hold other SKU requests open while one row completes its fallback. Assert extraction order after all rows settle.

## Risks and limits

- Out-of-order responses can misassign prices. Test reverse completion, duplicate names and a failed lookup together.
- Check matched and unresolved rows after a controlled miss and HTTP failure. Verify overlap through controlled promise ordering.

The change uses the existing single-query API, timeouts and worker configuration. A new throttling policy or infrastructure would require a separate decision. No product questions remain open.
