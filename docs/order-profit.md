# Partial-cost order profit

Every sale contributes its full charged amount to revenue and its known cost to production-cost reporting. A line whose saved `costComplete` is `false` contributes exactly zero profit. Complete lines (`costComplete` is `true`) retain their pricing and profit policy. Delivery fees remain excluded from profit and recorded expenses retain their existing treatment.

## Preserving calculation precision

The pricing provider calculates known unit cost to four decimals, while order lines store two-decimal costs. Recomputing a mixed order from those lines can change its complete-line profit: a complete line priced at 2.00 with raw cost 1.2345 and quantity 3 contributes 2.30 at creation, whereas its stored 1.23 unit cost would imply 2.31.

Order creation saves the calculated two-decimal profit in `orders.profit_snapshot` (`NOT NULL`) in the same transaction as required line completeness (`order_items.cost_complete NOT NULL`), saved recipe names, and totals. Fully costed orders use the saved total charged less the saved delivery fee and production cost. Mixed orders sum the margins of fully costed lines at pricing precision and round the sum once. Saved profit can be positive, zero or negative. The API exposes it through the existing financial fields. Order lines retain their two-decimal cost storage and top-item reporting uses that stored precision.

Order list, detail, sync snapshot downloads, current and previous dashboard totals, daily graph, recent orders, and average/median order profitability read `orders.profit_snapshot` directly without reconstructing missing snapshots from line items. Top-item reporting uses saved two-decimal complete-line accounting and excludes partial-line margins. Revenue, delivery and known production-cost totals remain separate facts. Currency results are rounded so floating-point subtraction cannot turn a frozen zero into residual profit.

Adding, removing or changing order lines saves the recalculated profit in the same transaction as the edited lines and totals. Retained lines use their saved prices and costs, and added lines use the accepted catalog pricing. Metadata edits preserve saved profit. Changing only the delivery fee adjusts the charged total by the fee difference and preserves saved profit. Catalog changes alone leave order history intact.

## Order API responses

Order list, detail, recent orders and order sync snapshots return profit, applied margin and saved production costs only for the shop Owner. Admin and Member responses omit these properties. Selling prices, order totals, delivery fees and authorized payment information remain available to all three roles.

Order commands apply the same policy to fresh responses, nested totals and error details. A sync retry checks the caller's current authorization before reading the saved response, then applies the caller's current profit permission when returning it. Existing saved responses retain their original contents and an authorized retry does not repeat the write.

For Admin and Member, clients accept omitted financial properties, including `netProfit`, `appliedProfitMargin`, `profitMarginPercent`, `totalCost` and line `unitCost`. The aggregate dashboard and inventory valuation additionally require `dashboard.view_financials`. Recent orders and low-stock counts remain available through the operational endpoints. [Route permission inventory](shop-permission-routes.md)
