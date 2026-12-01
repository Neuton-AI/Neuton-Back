# Shop permission route inventory

The server checks the selected shop's current membership on requests with `ShopGuard`. The session cookie identifies the account, `X-Shop-Id` selects the shop, and writes require the session's CSRF proof. Missing or expired authentication returns 401. Missing membership or a missing grant returns 403. Lookups for individual resources are scoped to the selected shop.

## Orders, payments and dashboard

| Route | Permission or effect | Test evidence |
| --- | --- | --- |
| `GET /api/v1/orders` | `orders.view`. `orders.view_profit` and `payments.view` control the respective fields. | [Order HTTP](../scripts/nest-orders.test.ts), [payment reads](../scripts/order-payment-read.integration.test.ts) |
| `GET /api/v1/billing/usage` | Any active shop member can see the plan and quota usage. Only an owner has billing management access. | [Billing usage and membership](../scripts/billing-usage.integration.test.ts) |
| `POST /api/v1/billing/checkout` | Shop owner only. Start, resume or verify the shop's checkout for a configured plan. `BILLING_CHECKOUT_ENABLED=false` stops new purchases while webhook processing and existing entitlements continue. Live checkout stays off until the [launch checklist](billing-launch.md) is approved. | [Checkout ownership and retry](../scripts/billing-checkout.integration.test.ts), [Activation rehearsal](../scripts/billing-activation.integration.test.ts) |
| `DELETE /api/v1/billing/checkout` | Shop owner only. Cancel the selected open checkout. Purchases awaiting provider confirmation stay open. | [Checkout ownership and retry](../scripts/billing-checkout.integration.test.ts) |
| `POST /api/v1/billing/portal` | Shop owner only. Generate a temporary session for the selected shop's mapped Paddle customer. The API key for the shop's Paddle environment needs Customer portal session write permission. | [Portal ownership and isolation](../scripts/billing-portal.integration.test.ts) |
| `POST /api/v1/billing/upgrade/preview` | Shop owner only. Preview a prorated Solo-to-Team upgrade using the configured Paddle environment. | [Upgrade retries and entitlement](../scripts/billing-upgrade.integration.test.ts) |
| `POST /api/v1/billing/upgrade` | Shop owner only. Confirm a fresh upgrade quote. The billing worker activates Team after payment completes. | [Upgrade retries and entitlement](../scripts/billing-upgrade.integration.test.ts) |
| `POST /api/v1/billing/downgrade` | Shop owner only. Confirm the selected shop's switch to Solo at renewal. | [Downgrade scheduling and entitlement](../scripts/billing-downgrade.integration.test.ts) |
| `GET /api/v1/orders/:id` | Same projection as the list. `X-Sync-Snapshot: true` also checks `orders.view` before reading the scoped revision. | [Sync reads and replays](../scripts/document-sync.integration.test.ts), [payment reads](../scripts/order-payment-read.integration.test.ts) |
| `POST /api/v1/orders` | `orders.create`. Creates a processing order using server-owned pricing and fulfillment state. | [Member create and edit](../scripts/nest-order-transition.integration.test.ts), [order HTTP](../scripts/nest-orders.test.ts) |
| `PATCH /api/v1/orders/:id` | `orders.edit`. Requires a current sync revision and a processing order. | [Member create and edit](../scripts/nest-order-transition.integration.test.ts), [edit concurrency](../scripts/new-order-concurrency.integration.test.ts) |
| `POST /api/v1/orders/:id/verify` | `orders.mark_delivered`. Marks delivered and applies its stock effects. | [Order transitions](../scripts/nest-order-transition.integration.test.ts) |
| `POST /api/v1/orders/:id/undo-delivery` | `orders.undo_delivery`. Reverses delivery and its stock effects. | [Order transitions](../scripts/nest-order-transition.integration.test.ts) |
| `POST /api/v1/orders/:id/payments` | `payments.record`. Records money already received. | [Payments](../scripts/order-payments.integration.test.ts) |
| `POST /api/v1/orders/:id/refund` | `payments.record_refund`. Records money already returned. | [Refunds](../scripts/order-refunds.integration.test.ts) |
| `POST /api/v1/orders/:id/cancel` | `orders.cancel`. Uses the current revision and preserves the documented stock and payment outcomes. | [Cancellation](../scripts/order-cancellation.integration.test.ts) |
| `DELETE /api/v1/orders/:id` | `orders.cancel`. Returns a reload conflict for authorized callers. | [Order HTTP](../scripts/nest-orders.test.ts) |
| `GET /api/v1/analytics/dashboard` | `dashboard.view_financials` for the aggregate dashboard, including trends and ranked financial data. | [Analytics](../scripts/analytics.test.ts) |
| `GET /api/v1/analytics/inventory-value` | `dashboard.view_financials` for stock valuation. | [Analytics](../scripts/analytics.test.ts) |
| `GET /api/v1/analytics/recent-orders` | `orders.view`. Applies the same financial and payment projection to the recent orders. | [Analytics](../scripts/analytics.test.ts) |
| `GET /api/v1/analytics/low-stock` | `inventory.view` for operational stock counts. | [Analytics](../scripts/analytics.test.ts) |

All order mutations project fresh output, nested totals, conflict details, and stored results using current grants. The legacy quote route is retired. [Order financial fields](order-profit.md#order-api-responses), [order HTTP tests](../scripts/nest-orders.test.ts)

## Receipts, recipes and inventory

| Route | Permission or effect | Test evidence |
| --- | --- | --- |
| `GET /api/v1/receipts` | `receipts.view` for shop-wide listing. | [Receipt HTTP](../scripts/nest-phase2.test.ts) |
| `GET /api/v1/receipts/queue/pending-count` | `receipts.view` for the active shop's processing count. | [Receipt grants](../scripts/receipts.test.ts) |
| `GET /api/v1/receipts/:id/status` | `receipts.view` for a scoped status lookup. | [Receipt grants](../scripts/receipts.test.ts), [receipt HTTP](../scripts/nest-phase2.test.ts) |
| `GET /api/v1/receipts/:id` | `receipts.view` for detail and sync snapshots, including another uploader's receipt in the same shop. | [Receipt HTTP](../scripts/nest-phase2.test.ts), [sync isolation](../scripts/document-sync.integration.test.ts) |
| `PATCH /api/v1/receipts/:id` | `receipts.edit_draft`. The receipt must still be editable when saved. | [Receipt grants](../scripts/receipts.test.ts), [edit and verify race](../scripts/receipt-inventory-integration.test.ts) |
| `POST /api/v1/receipts/:id/verify` | `receipts.verify`. Approval and associated stock updates form one operation. | [Verification HTTP](../scripts/verification-routes.test.ts), [receipt inventory](../scripts/receipt-inventory-integration.test.ts) |
| `DELETE /api/v1/receipts/:id` | Explicit 403 for every role. | [Receipt grants](../scripts/receipts.test.ts) |
| `GET /api/v1/recipes` | `recipes.view` for the active catalog. | [Catalog HTTP](../scripts/nest-catalog.test.ts), [catalog isolation](../scripts/nest-catalog.integration.test.ts) |
| `GET /api/v1/recipes/:id` | `recipes.view` for detail and sync snapshots. Archived records can still be read by ID. | [Catalog HTTP](../scripts/nest-catalog.test.ts), [archive and sync](../scripts/document-sync.integration.test.ts) |
| `POST /api/v1/recipes` | `recipes.create` for manual recipe creation in pending review. Enforces the shop's recipe cap when `BILLING_QUOTAS_ENABLED` is true. Quota enforcement defaults to off during rollout. | [Catalog HTTP](../scripts/nest-catalog.test.ts), [recipe cap](../scripts/billing-recipe-quota.integration.test.ts) |
| `PATCH /api/v1/recipes/:id` | `recipes.edit` for metadata and ingredient edits. | [Catalog HTTP](../scripts/nest-catalog.test.ts), [scoped links](../scripts/tenant-links.integration.test.ts) |
| `POST /api/v1/recipes/:id/manual-product` | `recipes.edit` for creating a product price in the recipe editor. | [Manual product](../scripts/manual-product.test.ts) |
| `POST /api/v1/recipes/:id/barcode-price` | `recipes.edit` for barcode lookup and saving a price. | [Recipe editor](../scripts/recipe-editor.test.ts) |
| `POST /api/v1/recipes/:id/verify` | `recipes.verify`. Ingredient corrections also require `recipes.edit` before replay or write. | [Verification HTTP](../scripts/verification-routes.test.ts), [atomic sync](../scripts/document-sync.integration.test.ts) |
| `DELETE /api/v1/recipes/:id` | `recipes.archive` via the legacy URL. Retains rows, order history and media. | [Archive and sync](../scripts/document-sync.integration.test.ts) |
| `GET /api/v1/inventory` | `inventory.view` for item and stock reads. | [Catalog isolation](../scripts/nest-catalog.integration.test.ts) |
| `POST /api/v1/inventory/adjust` | `inventory.adjust` for quantity-only corrections with a durable idempotency key. | [Adjustment grants](../scripts/inventory-adjustments.test.ts), [adjustment transaction](../scripts/inventory-adjustments.integration.test.ts) |
| `POST /api/v1/inventory` | Explicit 403 for standalone item creation for every role. | [Retired stock writes](../scripts/nest-catalog.test.ts) |
| `PATCH /api/v1/inventory/:id` | Explicit 403 for standalone metadata edits for every role. | [Retired stock writes](../scripts/nest-catalog.test.ts) |
| `DELETE /api/v1/inventory/:id` | Explicit 403 for standalone deactivation for every role. | [Retired stock writes](../scripts/nest-catalog.test.ts) |

The shared catalog verification and old orderable recipe routes are retired. [Verification HTTP](../scripts/verification-routes.test.ts), [catalog HTTP](../scripts/nest-catalog.test.ts)

## Uploads, processing and sync

| Route | Permission or effect | Test evidence |
| --- | --- | --- |
| `POST /api/v1/uploads/presign` | `receipts.upload` for receipts, `recipes.create` for recipe and product capture, `orders.edit` for a document attached to an existing scoped order. Renewal uses the saved kind and binding. | [Upload binding and retries](../scripts/media-uploads.test.ts), [upload HTTP](../scripts/nest-phase2.test.ts) |
| `POST /api/v1/uploads/complete` | Same grants, selected from the stored upload and its shop and document binding before dispatch. Each stable job acts on that bound document. Extraction leaves receipts and recipes for review and can autofill a processing order under the existing edit grant. | [Upload binding and retries](../scripts/media-uploads.test.ts), [upload HTTP](../scripts/nest-phase2.test.ts), [worker effects](../scripts/worker.test.ts) |
| `POST /api/v1/uploads/download-url` | `receipts.view`, `recipes.view` or `orders.view` for the document bound to the requested object. Covers originals, previews and legacy receipt and recipe paths. | [Signed downloads](../scripts/signed-download.test.ts), [group sources](../scripts/media-uploads.test.ts) |
| `POST /api/v1/sync/check` | `receipts.view`, `recipes.view` and `orders.view` select which entity kinds participate. Requires at least one and compares only scoped records. | [Sync isolation](../scripts/document-sync.integration.test.ts), [snapshot and compare](../scripts/sync-snapshot.test.ts) |
| `POST /api/v1/sync/changes` | Requires an active membership and at least one document read grant. Returns only changes in the current shop for readable kinds and resets the cursor when grants change. | [Incremental sync](../scripts/incremental-sync.integration.test.ts) |
| `GET /api/v1/sync/events` | Requires at least one of those read grants. Sends a shop-local reconciliation signal with an empty payload and rechecks membership on hints and heartbeats. | [Sync stream](../scripts/sync-stream.test.ts) |

Sync writes go through the individual document routes above. Each caller supplies its action, and authorization precedes replay lookup, conflict details and business writes. A missing or unknown action fails closed. [Policy and missing action](../scripts/shop-permissions.test.ts), [sync commit and replay](../scripts/document-sync.integration.test.ts)

## Settings, session and team

| Route | Permission or effect | Test evidence |
| --- | --- | --- |
| `GET /api/v1/session` | Signed-in account. Returns each membership's effective grants and uses `settings.view` to choose full configuration or operating defaults. | [Session HTTP](../scripts/nest-phase3.test.ts), [settings integration](../scripts/shops.integration.test.ts) |
| `GET /api/v1/shop` | `settings.view` for full settings. | [Settings integration](../scripts/shops.integration.test.ts) |
| `PATCH /api/v1/shop` | `settings.edit` to update configuration. | [Settings integration](../scripts/shops.integration.test.ts) |
| `GET /api/v1/shop/team/members` | `team.view` for the roster, including the Owner. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `PATCH /api/v1/shop/team/members/:membershipId` | `team.promote_member` or `team.demote_admin`, based on the locked target role. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `DELETE /api/v1/shop/team/members/:membershipId` | `team.remove_member` or `team.remove_admin`, based on the locked target role. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `POST /api/v1/shop/team/accounts/search` | Either `team.invite_member` or `team.invite_admin`. Account eligibility is scoped to this shop. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `GET /api/v1/shop/team/invitations` | `team.view_invitations` for both offered roles. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `POST /api/v1/shop/team/invitations` | `team.invite_member` or `team.invite_admin`, based on the validated offered role. | [Team integration](../scripts/shop-invitations.integration.test.ts) |
| `DELETE /api/v1/shop/team/invitations/:invitationId` | `team.cancel_member_invitation` or `team.cancel_admin_invitation`, based on the stored offered role. | [Team integration](../scripts/shop-invitations.integration.test.ts) |

The frontend uses the active membership's grants for routes, requests and controls. Target role selects the applicable grant for each team operation.

## Related routes with their own policies

| Route | Permission or effect | Test evidence |
| --- | --- | --- |
| `POST /api/v1/billing/webhooks/paddle/:environment` | Verifies Paddle's signature over the exact request body with the destination secret for `sandbox` or `live`. Set `PADDLE_SANDBOX_WEBHOOK_SECRET` or `PADDLE_LIVE_WEBHOOK_SECRET` to enable the corresponding endpoint. Successful delivery saves the event once before acknowledging it. `adjustment.created` and `adjustment.updated` are applied from the Paddle adjustment API: an approved full refund or chargeback ends that transaction's entitlement, and future renewal is canceled when no paid period remains. | [Signed delivery and replay](../scripts/billing-webhook.integration.test.ts), [Refund entitlement](../scripts/billing-refund.integration.test.ts) |
| `POST /api/v1/shops` | Signed-in account creates a shop and its initial Owner membership. | [Onboarding HTTP](../scripts/nest-phase3.test.ts) |
| `DELETE /api/v1/shops/:shopId` | Shop lifecycle requires ownership and matching name confirmation. | [Shop deletion](../scripts/shop-deletion.integration.test.ts) |
| `GET /api/v1/profile` | Signed-in account reads its own profile. | [Profile HTTP](../scripts/nest-phase3.test.ts) |
| `PATCH /api/v1/profile` | Signed-in account updates its own profile. | [Profile HTTP](../scripts/nest-phase3.test.ts) |
| `POST /api/v1/profile/password` | Signed-in account changes its own password using its current password. | [Identity HTTP](../scripts/nest-phase3.test.ts) |
| `GET /api/v1/shop-invitations` | Signed-in recipient sees their own pending invitations, including before joining a shop. | [Recipient integration](../scripts/shop-invitations.integration.test.ts) |
| `GET /api/v1/shop-invitations/events` | Signed-in recipient receives an empty inbox refresh event on connect and when a new invitation is committed for their account. Does not require an active shop. | [Recipient integration](../scripts/shop-invitations.integration.test.ts) |
| `POST /api/v1/shop-invitations/read` | Signed-in recipient marks their own displayed invitations read. | [Recipient integration](../scripts/shop-invitations.integration.test.ts) |
| `POST /api/v1/shop-invitations/:invitationId/accept` | Signed-in recipient accepts their own invitation and obtains its stored role. | [Recipient integration](../scripts/shop-invitations.integration.test.ts) |
| `POST /api/v1/shop-invitations/:invitationId/decline` | Signed-in recipient declines their own invitation. | [Recipient integration](../scripts/shop-invitations.integration.test.ts) |
| `GET /api/v1/categories` | Separate category policy allows all three roles to read categories in their shop. | [Category HTTP](../scripts/nest-catalog.test.ts) |
| `POST /api/v1/categories` | Separate category policy allows Owner and Admin to create a category. A category alone has no recipe or inventory effect. | [Category HTTP](../scripts/nest-catalog.test.ts) |

Health and `/api/v1/auth/*` use health or account-level rules. See [team and session contracts](shop-team-api.md) for payload and error details.

## Client and server rollout

The [PostgreSQL role journey](../scripts/shop-permissions.integration.test.ts) verifies shop isolation, profit omission for both Admin and Member, and permission changes on an existing session, including replay.

In a local Chrome smoke test, the production frontend bundle built from `6834f11` displayed `$0.00` profit and `NaN% margin` after a service-worker-controlled reload when the API omitted those fields. The current bundle denied a direct visit to `/orders/new` when the session omitted membership grants and made no order or recipe requests.

Make membership grants available in the session response first. Activate the compatible frontend in browser and PWA sessions before enabling profit redaction. With the current service-worker configuration, open tabs controlled by the previous service worker can delay activation until they close. Publishing the new assets alone does not complete this step.
