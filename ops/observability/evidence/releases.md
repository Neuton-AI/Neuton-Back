# Release Markers & Outage Behavior — Verification Evidence (T56)

## Verified Local Release & Outage Proofs

| Check | Verification Suite | Result |
| --- | --- | --- |
| Render API & Worker deployment verification (colocated + rollback + negative controls) | `scripts/render-release.test.ts` | Passed — authenticates terminal status, matches target/full SHA/deploymentId/action, ignores restarts/incomplete/mismatched callbacks. |
| Cloudflare Pages deployment verification (preview vs production + rollback + Vite build SHA) | `scripts/pages-release.test.ts`, `Neuton-Front`: `src/lib/telemetry.test.ts` | Passed — matches embedded `CF_PAGES_COMMIT_SHA`, isolates preview from production, strips credentials. |
| Single OTLP `deployment_succeeded` marker per service + cross-run dedupe + outage non-blocking | `scripts/release-marker.test.ts` | Passed — loopback OTLP delivery uses actual host completion timestamp, preserves same-SHA redeploys, deduplicates repeated runs, never blocks deploys or replays on exporter outage. |
| All 4 dashboards display verified release/rollback overlay & isolate environments | `ops/observability/dashboard.test.ts` | Passed — `overview`, `documents`, `dependencies`, and `investigation` all render the shared `event="deployment_succeeded"` annotation scoped by `$environment` and `$service`. |
| Bounded exporter outage isolation (no request blocking, no replay, healthy signals preserved) | `scripts/telemetry-delivery.test.ts` | Passed — rejecting/hanging/recovering OTLP exporters never block HTTP/worker execution or replay dropped logs. |

## Open Hosted Verification Items

- Trigger real Render and Cloudflare Pages staging/test deployments and one matched-revision rollback; inspect live Grafana Cloud Loki to confirm one marker per affected service and zero duplicate platform log ingestion.
