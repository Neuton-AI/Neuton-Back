# Log and signal delivery — operations guide

This document describes the production telemetry delivery path for Neuton-Back after the legacy Loki transport was retired (T12). It is written from the current source in `src/telemetry/`, `src/lib/logger/`, `src/env.ts`, and the compiled entry points `src/index.ts` and `src/worker.ts`.

## One delivery path

Every selected server record takes exactly one remote route: OTLP logs to the configured collector. There is no second remote log copy and no replay of dropped logs. Local stdout is the only secondary destination.

- Production: single-line Pino JSON on Render stdout plus one OTLP log export per selected record.
- Local/development: OTLP is opt-in; output stays local-inert by default. Pretty formatting is local only.
- The direct `pino-loki` path (`GRAFANA_LOG_URL`, `GRAFANA_LOKI_USER`, `GRAFANA_LOKI_TOKEN`, `SEND_LOCAL_LOGS`) and its dependency are removed. Nothing in `src/` reads those settings anymore. Tests that still reference them are negative-control fixtures proving legacy settings are inert.

## Service onboarding

Add an owned service by giving it a unique identity and registering it once:

1. Choose a service name from `APPROVED_TELEMETRY_SERVICES` in `src/telemetry/resources.ts` (`neuton-api`, `neuton-worker`). Frontend maps separately as `neuton-front`.
2. Wire the compiled entry point to preload `src/telemetry/bootstrap.ts` before the application import, exactly once:
   - API: `node --import ./dist/telemetry/bootstrap.js dist/index.js` (`npm start`)
   - Worker: `node --import ./dist/telemetry/bootstrap.js dist/worker.js` (`npm run start:worker`)
   - Dev: `tsx watch --import ./src/telemetry/bootstrap.ts src/index.ts` / `src/worker.ts`
3. Provide environment values (see Environment and resource mapping below). Enable and configure each remote signal independently. Local logging is available with remote export disabled.
4. Confirm bootstrap initializes exactly once and both compiled commands emit one `process_started` and one shutdown record per boot.

## Environment and resource mapping

Resource attributes use stable OpenTelemetry keys: `service.name`, `service.version`, `deployment.environment.name`, `service.instance.id`.

| Attribute | Source | Notes |
|---|---|---|
| `service.name` | `NEUTON_SERVICE_NAME`, else derived from entry point (`neuton-api` / `neuton-worker`) | Must be an approved service name |
| `service.version` | `RENDER_GIT_COMMIT`, then `GIT_SHA`, then `APP_VERSION` | Production with no valid version value reports `unknown`. Use the hosting-provided revision for production releases. |
| `deployment.environment.name` | `NEUTON_DEPLOYMENT_ENVIRONMENT`, then `LOG_ENV`, then `NODE_ENV` | One of `development`, `test`, `preview`, `staging`, `production` |
| `service.instance.id` | `${RENDER_INSTANCE_ID}.${processId}` | Instance from `RENDER_INSTANCE_ID`, process identity from a UUID generated once per boot. When the instance is unavailable, use that process UUID alone. |

Approved environments: `development`, `test`, `preview`, `staging`, `production`.

OTLP export is driven by `TELEMETRY_*` environment variables (resolved in `src/telemetry/exporters.ts`):

| Signal | Enable flag | Endpoint | Default state |
|---|---|---|---|
| logs | `TELEMETRY_LOGS_ENABLED` | `TELEMETRY_OTLP_LOGS_ENDPOINT` or `TELEMETRY_OTLP_ENDPOINT` + `/v1/logs` | opt-in |
| traces | `TELEMETRY_TRACES_ENABLED` | `TELEMETRY_OTLP_TRACES_ENDPOINT` or base + `/v1/traces` | opt-in; `NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT` enables the explicit loopback fallback |
| metrics | `TELEMETRY_METRICS_ENABLED` | `TELEMETRY_OTLP_METRICS_ENDPOINT` or base + `/v1/metrics` | opt-in |

Auth uses `TELEMETRY_OTLP_USER` / `TELEMETRY_OTLP_TOKEN` (Basic or Bearer). Endpoints must not embed credentials. In production endpoints must be HTTPS; non-production allows `http://localhost` loopback. A missing or invalid endpoint disables only that signal and is recorded as a config warning — it never blocks a request, worker, or bounded shutdown.

## Budgets

Plan usage from actual bytes, series, and measured sessions; changes to rates are operator-controlled:

- Logs: 35 GB/month
- Traces: 35 GB/month
- Metrics: 6,000 active series
- Faro sessions: 35,000/month (frontend, browser delivery)

Head sampling starts at measured canonical volume and reduces successful polling, routine sync, empty ticks, and low-value browser successes first. Warnings, failures, slow requests, anomalies, recoveries, critical transitions, and deployment markers are preserved during healthy delivery. Successful health probes are suppressed. Operations are counted before sampling.

Initial head sample rates for eligible new roots:

| Eligible new root | Initial head sample rate |
|---|---|
| Billing, quota, document processing | 100% |
| Authentication | 25% |
| Ordinary CRUD | 20% |
| Routine sync | 5% |
| Healthy routine probes | 0% |

Classify at span creation using only bounded available signals; use a safe default for unknown operations; never trust arbitrary client sample flags.

## Timeouts

Bounded defaults (`src/telemetry/exporters.ts`, `DEFAULT_TELEMETRY_LIMITS`):

| Limit | Default | Override env |
|---|---|---|
| Log export timeout | 3,000 ms | `TELEMETRY_EXPORT_TIMEOUT_MS` |
| Log queue size | 512 | `TELEMETRY_LOGS_MAX_QUEUE_SIZE` |
| Log max batch | 64 | `TELEMETRY_LOGS_MAX_BATCH_SIZE` |
| Log scheduled delay | 1,000 ms | `TELEMETRY_LOGS_SCHEDULED_DELAY_MS` |
| Trace export timeout | 3,000 ms | `TELEMETRY_EXPORT_TIMEOUT_MS` |
| Trace queue size | 512 | `TELEMETRY_TRACES_MAX_QUEUE_SIZE` |
| Trace max batch | 64 | `TELEMETRY_TRACES_MAX_BATCH_SIZE` |
| Trace scheduled delay | 2,000 ms | `TELEMETRY_TRACES_SCHEDULED_DELAY_MS` |
| Metrics export interval | 30,000 ms | `TELEMETRY_METRICS_EXPORT_INTERVAL_MS` |
| Metrics max batch | 256 | `TELEMETRY_METRICS_MAX_BATCH_SIZE` |
| Metrics cardinality limit | 500 | fixed |
| Shutdown/drain timeout | 3,000 ms | `TELEMETRY_SHUTDOWN_TIMEOUT_MS` |

Delivery policy defaults (`src/telemetry/delivery-state.ts`):

| Policy | Default | Override env |
|---|---|---|
| Failure confirmation threshold | 3 | `TELEMETRY_FAILURE_THRESHOLD` |
| Recovery probe interval | 30,000 ms | `TELEMETRY_RECOVERY_PROBE_INTERVAL_MS` |
| Recovery probe timeout | 2,000 ms | `TELEMETRY_RECOVERY_PROBE_TIMEOUT_MS` |

Int ranges are bounded; invalid values fall back to the default and emit a config warning. A timeout or missing exporter configuration never blocks a request, worker, or bounded shutdown.

## Privacy

- No session references, lease-bearing IDs, customer content, or raw payloads in exported records.
- Approved codes and counts only; SQL, templates, binds, prompts, outputs, signed URLs, filenames, and raw error text are excluded or redacted at the final serializer.
- Structured events pass validation and final redaction before output.
- Browser traffic disables replay and sends no session identifiers or SDK pseudonyms (Front concern).

## Quiet recovery

When a logging outage is confirmed (after `failureConfirmationThreshold` consecutive failures):

- Application logging is silenced, including stdout; affected buffers are discarded.
- No disk backlog and no replay. Records emitted before detection remain.
- Recursive exporter diagnostics are suppressed; a failed exporter cannot invoke itself.
- Healthy traces and metrics continue independently; audit and business writes are preserved.
- A bounded quiet-recovery probe (`createOtlpQuietProbe`) hits the collector with an empty OTLP body every `probeIntervalMs` (default 30 s, timeout 2 s), with tracing suppressed.
- On confirmed recovery, only new records are exported; pre-outage backlog is not replayed. Metrics filter points older than recovery.
- On shutdown, drains and exporter shutdown are bounded by `shutdownTimeoutMs`; telemetry shutdown cannot block ordinary application cleanup and runs once per entry point.

## Live prerequisite — hosted forwarding

Hosted Render external forwarding for the API and worker must be verified before enabling OTLP logs to the same Loki destination. This is an open prerequisite carried forward from T09 and remains unchecked: do not treat it as satisfied by this task.

## Verification

- Fresh install: `npm ci` from the updated `package-lock.json` into a real private `node_modules` (never a junction/shared directory).
- `npm run build` must pass for both compiled commands.
- `scripts/logger-env.test.ts`, `scripts/telemetry-startup.test.ts`, `scripts/telemetry-delivery.test.ts`, `scripts/otlp-log-transport.test.ts`, and `scripts/logger.test.ts` run against synthetic configuration and loopback endpoints.
- `git diff --check` must be clean.
