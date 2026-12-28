# Billing launch checklist

Paddle's [go-live checklist](https://developer.paddle.com/build/go-live-checklist/) separates sandbox testing, live account verification, and the first live payment. This file records what Neuton has already exercised and what must stay off until those live checks are approved separately.

Live checkout is not enabled. `PADDLE_CHECKOUT_ENVIRONMENT` is unset in this workspace, so `configuredCheckout()` does not offer purchases. Leave it unset in production until the outstanding checks below are done.

## Sandbox evidence already recorded

These happened against Paddle sandbox in earlier slices. This readiness pass did not create another sandbox purchase.

| Check             | Evidence                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Catalog           | Product `pro_01m8mg4xarfmb8mb0gjeztappr`. Solo `pri_01m8mg4xer766rrq7cpxaw9q59` at $26.99. Team `pri_01m8mg4xjhdwjtj9ktdj02zqkw` at $84.99. Both prices use location-based tax.                  |
| Checkout          | Solo invoice `157000-10003` completed after one sandbox transaction. The shop stayed Free until reconciliation, then became Solo.                                                                |
| Portal            | Sandbox invoice `157000-10004` opened for the owning shop. A second shop kept a separate customer and invoice history. The test payment method was replaced in the portal.                       |
| Downgrade renewal | Team purchase `txn_01m8mk12kyxhty46r3pn8ac88r` on `sub_01m8mk3er3ffg0tjbdzr4gn1n9`, then completed Solo renewal invoice `157000-10002`, transaction `txn_01m8mn1cb656vq26ss2cbdjvz1`, at $26.99. |
| Upgrade           | Approved sandbox invoice `157000-10009` moved the shop to Team and kept the current receipt count. A declined payment stayed on Solo.                                                            |
| Cancellation      | A sandbox cancellation event kept Solo through the paid period and moved the shop to Free at the cutoff.                                                                                         |
| Refunds           | Disposable PostgreSQL applied approved full refunds and chargebacks to the matching transaction only. No separate sandbox refund invoice was created in that slice.                              |
| Public prices     | Landing and Plan & usage show Free $0, Solo $26.99, and Team $84.99, with the location tax wording and a link to the Paddle refund policy.                                                       |

The sandbox default payment link is still `https://localhost:4492/checkout`. Paddle rejected clearing it. Replace it with the hosted sandbox URL before shared sandbox testing, and with an approved domain before any live checkout.

## Staging rollback

Quota enforcement is active from the first request and uses the shop's effective tier. New shops start on Free. The checkout switch controls whether shops can start new purchases.

1. Keep the webhook secrets and the environment API key in place so signed events and existing entitlements continue.
2. Set `BILLING_CHECKOUT_ENABLED=false` and restart the API. Checkout and the plan list stop offering Solo and Team. Portal, upgrades for an existing subscription, and webhook intake stay available.
3. Preserve `shop_billing`, `document_usage`, and Paddle customer rows during rollback.

## First live purchase

Watch the worker logs for these events. They include shop, checkout, or event identifiers and do not include API keys or webhook secrets.

| Event                            | Meaning                                                                | Action                                                                        |
| -------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `billing_checkout_stuck`         | An open checkout has had a create attempt for at least 15 minutes.     | Read that shop's checkout intent and reconcile it before retrying a purchase. |
| `billing_event_failed`           | A signed Paddle event is still unprocessed after at least one attempt. | Read the event id, fix the handler, and let the retry lease run.              |
| `billing_reservation_abandoned`  | A recipe or receipt hold is past its lease.                            | Confirm the upload is not still queued, then let the sweep release it.        |
| `Paddle billing read will retry` | A provider read failed.                                                | Leave the local entitlement unchanged until a later read succeeds.            |

After the first approved live purchase, confirm one subscription for that shop, the plan matching the paid price, and a `2xx` webhook delivery in Paddle. If a second subscription appears, or the plan does not match the completed transaction, set `BILLING_CHECKOUT_ENABLED=false` and investigate before another purchase.

## Outstanding before a live purchase

These are still required by Paddle and are not done here.

- An account administrator completes live seller verification. Neuton has not queried a live account.
- Recreate the Solo and Team prices in the live catalog at 2699 and 8499 cents with `tax_mode=location`. Put the new ids in `PADDLE_LIVE_SOLO_PRICE_ID` and `PADDLE_LIVE_TEAM_PRICE_ID`. Do not reuse the sandbox ids.
- Create a live API key and a `live_` client token. Point a live notification destination at `https://<public-host>/api/v1/billing/webhooks/paddle/live` and store its signing secret in `PADDLE_LIVE_WEBHOOK_SECRET`. The handler verifies `Paddle-Signature` over the raw body and returns 404 when that secret is absent.
- Submit the checkout domain for approval. The live default payment link has to be that approved domain, not localhost.
- Publish Neuton's own terms, privacy, and refund pages. The landing footer currently links to `#privacy` and `#terms`. The pricing section links to Paddle's refund policy. Paddle's verification looks for reachable public policies.
- Only then set `PADDLE_CHECKOUT_ENVIRONMENT=live` and `BILLING_CHECKOUT_ENABLED=true` for the first controlled purchase. That change needs separate approval.
