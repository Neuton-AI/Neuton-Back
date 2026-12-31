# Customer Investigation Paths — Verification Evidence (T55)

## Verified Local Cross-System Scenarios

| Scenario | Proof & Verification Suite | Key Verified Invariants |
| --- | --- | --- |
| Sampled & unsampled receipt processing + fallback + rollback | `Neuton-Back`: `scripts/processing-commit.test.ts`, `scripts/billing-worker-settlement.integration.test.ts`, `scripts/billing-recipe-quota.integration.test.ts` (disposable PostgreSQL) | `document_processing_completed` separates `lastCompletedStage` vs failed `stage`, records `documentState`, `fallback`, approved item counts, and restricted ISO-4217 `totalAmountMinor`; zero merchant/item names; matches stored PostgreSQL rows. |
| First-attempt permanent failure, retry, stall, stale callback | `Neuton-Back`: `scripts/worker-attempt.test.ts`, `scripts/billing-bullmq-retry.integration.test.ts` (disposable PostgreSQL + Docker Redis) | Fresh `jobRunId` per attempt; BullMQ W3C `traceparent` crosses producer→worker processes; lease-bearing `job.id` excluded from spans/logs; late callbacks cannot misattribute a newer pickup. |
| Unresolved quota hold & delayed recovery | `Neuton-Back`: `scripts/billing-upload-recovery.integration.test.ts` (disposable PostgreSQL) | `quota_outcome_recorded` proves `affectedRowCount`, distinguishes `stale_attempt`, `already_released`, `failed` (`compensation_failed`), and later searchable `quota.sweep` / `recovered`. |
| Browser-only & edge-only failures | `Neuton-Front`: `src/components/ErrorBoundary/tests/AppErrorBoundary.test.tsx`, `functions/api-proxy.test.ts`, `src/lib/api.test.ts` | Copyable `diagnosticId` shown only for actionable references; offline errors never promise server delivery; Cloudflare Pages edge proxy assigns a validated `X-Request-Id` / `diagnosticId` on upstream failure. |
| Denied API, sync resets, & offline retries | `Neuton-Back`: `scripts/sync-stream.test.ts`, `scripts/sync-events.test.ts`, `scripts/shop-permissions.integration.test.ts`; `Neuton-Front`: `src/features/sync/sync.test.ts`, `src/features/orders/ordersApi.test.ts` | `X-Sync-Run-Id` correlates pages; `syncOutcome="reset"` distinguished from ordinary 200; stream lifetimes excluded from interactive HTTP p95; `x-sync-id` preserves `mutationId` across retries with deduplicated logical confirmation. |
| Live vs sandbox billing ingress & failed application | `Neuton-Back`: `scripts/billing-webhook.integration.test.ts`, `scripts/billing-recovery.integration.test.ts`, `scripts/billing-checkout-reconciliation.integration.test.ts` | Invalid signatures separated without payload/eventId; replay produces 1 `accepted` + `duplicate` and 1 business effect; failed application links `billingEventId`, `checkoutId`, `shopId`. |

## Open Hosted Verification Items

- Live Grafana Cloud dashboard lookup against ingested production/staging Loki + Tempo + Mimir + Faro records (requires hosted tenant credentials at deployment).
