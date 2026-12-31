# Grafana Dashboard Generation & Import Guide (T48)

All four Neuton dashboards share `ops/observability/dashboards/shared.json` (environment & service filters, verified release/rollback annotation overlay, and safe trace/log links).

## Reproducible Rendering

Render any dashboard for a target Grafana stack by supplying the target's actual data source UIDs (`DS_LOKI`, `DS_TEMPO`, `DS_MIMIR`, `DS_FARO`) to `renderDashboard()` in `ops/observability/dashboards/render.ts`:

- `overview.json` (`uid: neuton-overview`)
- `documents.json` (`uid: neuton-documents`)
- `dependencies.json` (`uid: neuton-dependencies`)
- `investigation.json` (`uid: neuton-investigation`)

## Import & Access Control Checklist

1. Import into a dedicated **Neuton Observability** folder in Grafana Cloud.
2. Restrict folder permissions on `neuton-investigation` to authorized operators (`Admin`, `Editor`, `SupportInvestigator`) — customer-linked IDs and receipt financial aggregates must never be exposed to public/viewer links.
3. Verify the `$environment` dropdown isolates `production` from `staging`/`preview`/`test` and confirm each verified release marker appears once per affected service (`neuton-api`, `neuton-worker`, `neuton-front`).
4. Confirm log → trace links only open Tempo when `trace_flags="01"` so unsampled records never present broken trace links.
