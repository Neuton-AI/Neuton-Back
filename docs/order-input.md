# Reviewed order input

`POST /api/v1/orders` requires the final `deliveryFee`, including an explicit zero when delivery is free. The shop default prefills the draft. Fees accept finite nonnegative numbers or decimal strings with up to two fractional digits, up to 99,999,999.99. Delivery is excluded from net profit.

Send a trimmed nonblank `customerName` of up to 160 characters, a trimmed nonblank `destinationAddress` of up to 300 characters, and a calendar `deliveryDate` in `YYYY-MM-DD` format. Delivery must be on or after the order date in the shop's time zone. The server uses the current time when `orderDate` is omitted.

Submit one to 100 lines with a `recipeId`, a positive whole-number `quantity`, and an `expectedUnitPrice` as a bounded, exactly two-decimal string. The optional `confirmedUnavailableRecipeIds` array contains unique UUIDs from the submitted lines. The server rejects unrecognized fields, including `unitPrice` and `deliveryDistanceKm`.

The server compares expected prices and verifies exclusions in the same transaction that saves the order. Changed prices and unconfirmed changes in availability require renewed review. [Atomic source review](order-review.md)
