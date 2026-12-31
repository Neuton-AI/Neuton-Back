# Observability & Logging (#322) — Acceptance & Paired Revisions (T57)

## Candidate Paired Revisions

| Repository | Branch | Integration Commit | Build & Typecheck |
| --- | --- | --- | --- |
| `Neuton-Back` | `feat/FB/n322-observability-logging` | Current HEAD (includes T01–T57) | `npm run build` + `npm run typecheck:test` passed |
| `Neuton-Front` | `feat/FB/n322-observability-logging` | `6d9a96c` (includes T16–T19, T21, T28, T37–T39, T44) | `npm run build` (`tsc -b --noEmit` + `vite build`) passed |

## Contract Verification

- **HTTP / Edge / Browser**: Single `diagnosticId` contract across `Neuton-Back`, Cloudflare Pages proxy (`functions/api-proxy.ts`), and `Neuton-Front`; `jobId` removed from public upload completion responses.
- **Queue / Worker**: Single validated W3C `traceparent` BullMQ schema; `mediaJobId` / `quotaLeaseToken` kept internal; fresh `jobRunId` per attempt.
- **Events / Logger**: Strict `schemaVersion: 1` Zod event union; `pino-loki` retired; raw `Error`/string-first overloads, `withDynamic`, and standalone `'gemini'` logger service removed.
- **Dashboards & Alerts**: Frozen mapping (`ops/observability/mapping.md`, `metrics.json`), 4-meter headroom model (`usage.md`, `usage.json`), 4 dashboards (`overview`, `documents`, `dependencies`, `investigation`), P1/P2 rules + email-only routing (`p1.yaml`, `p2.yaml`, `routes.yaml`, `email.tmpl`), and runbooks (`investigate.md`, `p1.md`, `p2.md`, `notifications.md`, `rollback.md`, `cutover.md`).

## Remaining Hosted Cutover Prerequisites (Owner Decision Gate)

1. Provision Grafana Cloud data source UIDs (`DS_LOKI`, `DS_TEMPO`, `DS_MIMIR`, `DS_FARO`) and `${ALERT_EMAIL_TO}` recipient; verify OTLP resource label promotion keeps `service_version` and `service_instance_id` out of indexed labels.
2. Verify live Render (`neuton-api`, `neuton-worker`) and Cloudflare Pages (`neuton-front`) release markers, rollback annotations, Faro session accounting, and test-mailbox P1/P2/resolved emails.
3. Deferred scope (not part of #322): external uptime / missing-schedule absence checks belong to #321.
