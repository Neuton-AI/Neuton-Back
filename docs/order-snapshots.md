# Order snapshots

`POST /api/v1/orders` requires a valid calendar `deliveryDate` (`YYYY-MM-DD`, nonzero year, on or after `orderDate` in the shop's time zone). Explicit `null` or timestamps are rejected on creation. `PATCH /api/v1/orders/:id` accepts an updated `YYYY-MM-DD` date or `null` when clearing it, so `OrderDto.deliveryDate` is `string | null`. `orderDate` remains an ISO timestamp.

Order creation and line edits freeze `recipeName` (`string`), `unitPrice`, `unitCost`, `costComplete` (`boolean`), and `orders.profit_snapshot` (`numeric(10,2)`) in the same transaction. Both `order_items.cost_complete` and `orders.profit_snapshot` are required (`NOT NULL`) in `drizzle/0000_baseline.sql` without silent defaults, and `finished_stock.cost_complete` copies the saved line completeness when made items are retained on cancellation. Caller-supplied completeness or profit overrides are rejected.

Sync snapshot downloads (`GET /api/v1/orders/:id` with `X-Sync-Snapshot: true`) reuse the same detail DTO and role-based financial and payment redaction as normal reads. [Partial-cost order profit](order-profit.md)
