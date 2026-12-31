# Observed Field Mapping & Cardinality Contract (T46)

This document freezes the exact field names, units, resource attributes, structured metadata, and privacy boundaries produced by `neuton-api`, `neuton-worker`, and `neuton-front` (`Neuton-Back` + `Neuton-Front`) for Grafana Cloud (`Loki`, `Tempo`, `Mimir`, and `Faro`).

## Data Sources (Import Parameters)

All versioned dashboards and alert rules parameterize Grafana data source UIDs so staging/test and production stacks import cleanly without hardcoded tenant IDs:

| Logical Role | Template Variable / UID Placeholder | Backend Store |
| --- | --- | --- |
| Logs & release markers | `${DS_LOKI}` | Grafana Cloud Loki (OTLP `/v1/logs`) |
| Distributed traces | `${DS_TEMPO}` | Grafana Cloud Tempo (OTLP `/v1/traces`) |
| Metrics & alert series | `${DS_MIMIR}` | Grafana Cloud Mimir / Prometheus (OTLP `/v1/metrics`) |
| Browser telemetry | `${DS_FARO}` / `${DS_LOKI}` | Grafana Cloud Faro Web SDK (`FetchTransport`) |

## OTLP Resource Mapping

| OTLP Resource Attribute | Loki / Mimir Indexed Label | Promotion Policy |
| --- | --- | --- |
| `service.name` | `service_name` | **Indexed** (`neuton-api`, `neuton-worker`, `neuton-front`) |
| `deployment.environment.name` | `deployment_environment_name` | **Indexed** (`production`, `staging`, `preview`, `test`, `development`) |
| `service.version` | Structured metadata only | **Do not promote to indexed label** (avoids per-deploy series/stream churn) |
| `service.instance.id` | Structured metadata only | **Do not promote to indexed label** (ephemeral Render instance + boot UUID) |

## High-Cardinality Exclusion Rule

The following fields **must never** be promoted to Loki stream labels or Mimir metric labels; they live strictly in Loki structured metadata / JSON body or Tempo span attributes:

- `requestId`, `diagnosticId`, `trace_id`, `span_id`
- `shopId`, `userId`, `uploadId`, `receiptId`, `recipeId`, `orderId`, `jobRunId`, `syncRunId`, `mutationId`, `billingEventId`, `checkoutId`, `runId`
- `version`, `instanceId`, `processId`, `deploymentId`, `fingerprint`, `totalAmountMinor`, raw URLs

## Signal Field Reference

### 1. Server Structured Logs (Loki via OTLP)

Emitted by `src/lib/logger/index.ts` and validated by `src/lib/logger/events.ts` (`schemaVersion: 1`).

- **Envelope**: `schemaVersion`, `timestamp`, `level`, `service`, `environment`, `version`, `entryPoint`, `instanceId`, `processId`
- **Trusted correlation**: `requestId`, `diagnosticId`, `trace_id`, `span_id`, `trace_flags`, `shopId`, `userId`, `uploadId`, `receiptId`, `recipeId`, `orderId`, `jobRunId`, `syncRunId`, `mutationId`, `billingEventId`, `checkoutId`, `runId`
- **Event families**:
  - HTTP & streams: `http_request_completed`, `sync_completed`, `sync_stream_event`, `auth_access_denied`, `security_event`
  - Dependencies & DB: `dependency_call_completed`, `circuit_breaker_transition`, `db_transaction_settled`
  - Workflows & quota: `upload_dispatched`, `worker_attempt_completed`, `document_processing_completed`, `quota_outcome_recorded`
  - Billing & schedules: `billing_event_processed`, `scheduled_run_completed`, `storage_cleanup_completed`, `independent_failure_recorded`
  - Lifecycle & releases: `process_started`, `process_shutdown`, `process_start_failed`, `deployment_succeeded`
- **Duration unit in logs**: `durationMs`, `queueWaitMs`, `sessionStoreDurationMs`, `oldestUnresolvedAgeMs` are in **milliseconds (`ms`)**.

### 2. Metrics (Mimir via OTLP)

See `ops/observability/metrics.json` for the complete machine-readable catalog.

- **Duration unit in Mimir**: **seconds (`s`)** (`_seconds_bucket`, `_seconds_sum`, `_seconds_count`).
- **Counters**: `_total` suffix in Prometheus/Mimir, incremented **before** trace sampling so throughput and error ratios are always unsampled.
- **Interactive HTTP latency exclusion**: `neuton.http.request.duration` excludes `neuton.operation.class="stream"` (long SSE lifetimes) and suppresses healthy `/health` probes under `1000ms`.

### 3. Traces (Tempo via OTLP)

- **Context propagation**: W3C `traceparent` on approved same-origin `/api/v1/*` requests and BullMQ media jobs (`src/lib/queue.ts`). Never sent to signed storage URLs or `/api/v1/auth/complete`.
- **Safe log ↔ trace pivots**:
  - Log → Trace: only render a Tempo link when `trace_id` is present **and** `trace_flags="01"` (sampled). When `trace_flags="00"` or absent, show logs honestly without a broken trace link.
  - Trace → Log: pivot from `trace_id` into Loki `{service_name=~"$service", deployment_environment_name="$environment"} | trace_id="$trace_id"`.

### 4. Browser Telemetry (Faro)

Emitted by `Neuton-Front/src/lib/telemetry.ts` (`beforeSend` allowlist):

- **Session suppression**: `session.id` and `x-faro-session-id` are stripped at source; no replay or local/session storage persistence.
- **Allowed events**: `browser_upload_completed`, `browser_sync_run`, `browser_document_confirmation_completed`, `browser_mutation_completed`, `neuton.customer_action`, `faro.performance.resource` (sampled), and `ReactRenderError` / `ChunkLoadError` exceptions.
- **Allowed correlation**: `diagnosticId`, `uploadId`, `documentId`, `actionId`, `syncRunId`, `mutationId`, `orderId`, `route` (matched template only, never raw query/hash).

## Hosted Ingestion Note

Live tenant data source UIDs and Grafana Cloud OTLP default resource-label promotion settings must be confirmed once during hosted stack provisioning before enabling live alert notifications.
