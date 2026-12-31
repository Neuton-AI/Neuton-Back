# Single Coordinated Cutover Runbook (T57)

## Pre-Cutover Checklist

1. Confirm paired candidate revisions (`Neuton-Back` + `Neuton-Front` listed in `ops/observability/evidence/acceptance.md`) passed all local unit, PostgreSQL, Redis, and production build checks.
2. Provision Grafana Cloud folder **Neuton Observability**, render and import all 4 dashboards via `ops/observability/dashboards/render.ts`, and import `alerts/p1.yaml`, `alerts/p2.yaml`, `alerts/routes.yaml`, and `alerts/email.tmpl` with `${ALERT_EMAIL_TO}`.
3. Verify Render environment variables (`TELEMETRY_OTLP_*`, `TELEMETRY_*_ENABLED`, `NEUTON_SERVICE_NAME`, `NEUTON_DEPLOYMENT_ENVIRONMENT`) and Cloudflare Pages variables (`VITE_BROWSER_FARO_COLLECTOR_URL`, `VITE_BROWSER_FARO_APP_KEY`, `PAGES_PROXY_GRAFANA_OTLP_LOGS_ENDPOINT`, `PAGES_PROXY_GRAFANA_OTLP_LOGS_AUTHORIZATION`, `PAGES_PROXY_LOGS_DEPLOYMENT_ENVIRONMENT`, `CF_PAGES_COMMIT_SHA`) are set. Store `PAGES_PROXY_GRAFANA_OTLP_LOGS_AUTHORIZATION` as a Pages Secret.

## Coordinated Rollout Sequence

1. **Quiesce / Drain In-Flight Queue Work**: Allow active BullMQ media jobs on `neuton-worker` to finish (`worker.close()` waits for active locks; `attempts.flush()` finalizes pending summaries).
2. **Deploy Backend Together (`neuton-api` + `neuton-worker`)**: Deploy the candidate `Neuton-Back` revision to Render. Confirm both services emit `process_started` and one verified `deployment_succeeded` marker each.
3. **Deploy Frontend (`neuton-front`)**: Deploy the paired `Neuton-Front` revision to Cloudflare Pages. Confirm one verified `deployment_succeeded` marker with matching `CF_PAGES_COMMIT_SHA`.
4. **Post-Cutover Verification**:
   - Confirm all 3 services show verified release markers on `neuton-overview`.
   - Confirm unsampled `diagnosticId` lookup works on `neuton-investigation` without Tempo.
   - Confirm usage projections in `ops/observability/usage.md` stay below the 60%/70% operating budgets.

## Rollback

If any P1 condition triggers or paired contracts disagree, execute `ops/observability/runbooks/rollback.md` to restore the previous matched `Neuton-Back` and `Neuton-Front` revisions together.
