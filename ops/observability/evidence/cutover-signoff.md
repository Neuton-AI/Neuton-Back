# Observability & Logging (#322) — Cutover Sign-Off (T57)

## Code & Local Verification Status

All 57 planned tasks across `Neuton-Back` (`feat/FB/n322-observability-logging`) and `Neuton-Front` (`feat/FB/n322-observability-logging`) are implemented and locally verified:

- **Signal Delivery & Contract (T01–T12, T42)**: OTLP-only delivery for logs/traces/metrics (`pino-loki` retired), preloaded Node SDK bootstrap, bounded export queues/timeouts/shutdown, head sampling before trace drop, strict typed event schemas (`schemaVersion: 1`), zero raw `Error`/string-first overloads, zero `job.id` or secret leakage.
- **HTTP, Edge, Browser & Sync Correlation (T13–T21, T28, T37–T39)**: Single `http_request_completed` owner, validated `diagnosticId` contract across Cloudflare Pages edge proxy + React ErrorBoundary + copyable UI, Faro `beforeSend` allowlist with session suppression, `X-Sync-Run-Id` & `x-sync-id` (`mutationId`) correlation with deduplicated logical confirmation.
- **Dependencies, Worker, Persistence, Quota, Billing & Cleanup (T22–T27, T29–T36, T40–T41)**: Actual `postgres.js` query/transaction settlement evidence, Gemini/Scrapy/R2/HEIC/Paddle dependency telemetry by stable capability, BullMQ W3C `traceparent` propagation, `WorkerAttempts` with fresh `jobRunId`, stage-separated `document_processing_completed`, row-count-proven `quota_outcome_recorded`, billing webhook/worker/reconciliation telemetry, empty-run-suppressed worker sweeps, and API storage cleanup without fake traces.
- **Releases, Dashboards, Alerts & Runbooks (T43–T56)**: Render & Pages deployment verification + OTLP `deployment_succeeded` publisher, frozen field mapping (`mapping.md`, `queries.md`, `metrics.json`), 4-meter free-tier headroom model (`usage.md`, `usage.json`, `usage.test.ts`), shared renderer + 4 Grafana dashboards (`overview`, `documents`, `dependencies`, `investigation`), P1/P2 alert rules + email-only routing (`p1.yaml`, `p2.yaml`, `routes.yaml`, `email.tmpl`, `rules.test.ts`), and operator runbooks (`investigate.md`, `p1.md`, `p2.md`, `notifications.md`, `rollback.md`).

## Required Hosted Cutover Gate (Owner Action Before Production Enablement)

The following items require live hosted credentials/infrastructure and remain open for the owner's single coordinated cutover:

1. **Grafana Cloud Provisioning**: Supply actual `${DS_LOKI}`, `${DS_TEMPO}`, `${DS_MIMIR}`, `${DS_FARO}` UIDs and `${ALERT_EMAIL_TO}` recipient; import the 4 dashboards via `ops/observability/dashboards/render.ts` and the P1/P2/email rules; confirm `service_version` / `service_instance_id` are not promoted to indexed labels.
2. **Hosted Signal & Faro Check**: Deploy paired `Neuton-Back` (Render) and `Neuton-Front` (Cloudflare Pages) staging/production builds; verify live OTLP log/trace/metric ingestion and Faro session accounting.
3. **Hosted Release & Alert Drill**: Run one verified deploy + rollback to confirm `deployment_succeeded` annotations across all 4 dashboards, and fire one test P1, P2, and resolved email to the test mailbox.
4. **Optional HEIC Fixture**: Run one real HEIC image conversion in staging if desired.
