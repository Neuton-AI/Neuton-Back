# Release status and Grafana access

T03 evidence captured December 29, 2026, at Back revision `77fce2bffd8379f4fd31a34598b9927d902369d9` and Front revision `5ed1ec82f4a39dbe198cc6b732800fdba91eb4cb`. See `Neuton-Front/ops/observability/pages.md` for Pages and Faro evidence.

## Render deployment status

The Back repository has no tracked `render.yaml`. Its GitHub workflows `ci.yml` and `quality-gates.yml` run verification and contain no Render deployment or completion step. `package.json` defines API and worker entry points as `npm start` and `npm run start:worker`. The workspace service IDs, auto-deploy settings, target environments and actual start commands are dashboard configuration and remain unverified.

| Purpose | Render API v1 evidence |
| --- | --- |
| Map services | `GET https://api.render.com/v1/services` supplies workspace service IDs. Confirm the repository, branch, start command and environment for each ID before adding it to the release runner. |
| Discover deploys | `GET /v1/services/{serviceId}/deploys` supplies deploy records. Page through a bounded lookback window and track each candidate by deploy ID. |
| Confirm completion | `GET /v1/services/{serviceId}/deploys/{deployId}` supplies `id`, `commit.id` for Git-backed deploys, `status`, `trigger` and `finishedAt`. Match the expected full SHA and require `status=live` and a valid `finishedAt` for a success marker. Use `finishedAt` as the marker time. A queued, failed, canceled, deactivated or otherwise unverified record produces no marker. |
| Verify rollback | `POST /v1/services/{serviceId}/rollback` accepts the target `deployId`. Render reuses that artifact in a new deploy. Verify the resulting deploy ID through the same status endpoint, with `trigger=rollback`, the restored SHA and its own `finishedAt`. The API rollback leaves auto-deploy on. Dashboard rollback disables it. Render reapplies selected configuration for the rollback while retaining saved service settings for later deploys. |

Use a trusted runner with a workspace API key authorized to read service and deploy status, sent as a bearer credential. Keep permissions to initiate deploys or rollbacks with the operator performing the isolated test. Host API keys are also separate from the OTLP write credential used to emit markers. [Render authentication](https://api-docs.render.com/reference/authentication) · [List services](https://api-docs.render.com/reference/list-services) · [List deploys](https://api-docs.render.com/reference/list-deploys) · [Retrieve deploy](https://api-docs.render.com/reference/retrieve-deploy) · [Rollback API](https://api-docs.render.com/reference/rollback-deploy) · [Render rollback behavior](https://render.com/docs/rollbacks)

For separately deployed API and worker processes, poll and match each Render service ID independently. For colocation, emit one marker each for `neuton-api` and `neuton-worker` from the same verified deploy ID, SHA and completion time once the start command and runtime evidence establish that both processes rolled out. Render Free instances support web services but no standalone background worker. Verify the worker through the existing deployment topology or an already authorized worker target. Use `RENDER_GIT_COMMIT` for executing revision and `RENDER_INSTANCE_ID` for runtime instance. Deduplicate by platform, mapped target, logical service and deploy ID. A fresh deploy of the same SHA has its own deploy ID. [Render Free instances](https://render.com/docs/free) · [Render environment variables](https://render.com/docs/environment-variables)

Render can auto-deploy a linked branch on commit or after CI checks pass, depending on service settings. It also supports operator, API and deploy-hook initiations. A deploy hook starts a deploy. Render's `deploy_ended` completion webhook requires Pro or higher. The no-purchase path is a bounded GitHub Actions poll after a trusted push or deployment workflow and scheduled reconciliation of the host deploy list. The schedule covers out-of-band automatic deploys, dashboard actions and rollbacks that cannot be inferred from a repository push. If a rollout is already superseded when the poll runs, the documented service Events API (`GET /v1/services/{serviceId}/events` and `GET /v1/events/{eventId}`) is a candidate for corroborating a successful `deploy_ended` event for the same deploy ID and its recorded `finishedAt`. Verify that path on the isolated target before using it to backfill markers. [Render deploys](https://render.com/docs/deploys) · [Render deploy hooks](https://render.com/docs/deploy-hooks) · [Render webhooks](https://render.com/docs/webhooks) · [List events](https://api-docs.render.com/reference/list-events) · [Retrieve event](https://api-docs.render.com/reference/retrieve-event)

## Account evidence and T45 blocker

The names-only GitHub Actions secret query returned `[]` for each repository. The GitHub deployments and environments lists were empty. Back `main` revision `5a35a0487e060d18ed397f469a79177fe4f77cdd` had GitHub Actions checks and no Render check or commit status. Front has two Cloudflare-supplied check results for the same known Front SHA, recorded in the Pages notes.

Render CLI and an existing Render API credential were unavailable in this worktree. T45 needs an authorized isolated Render target with a confirmed service map and authenticated read access, an isolated Pages project with authenticated status access, and an isolated Loki marker destination. Compare one actual successful rollout and rollback per host against full SHAs, host IDs and completion times, and verify the expected per-service markers, including a repeated delivery and a same-SHA redeploy. An unavailable or ambiguous host record should leave the marker pending.

## Trusted release runner setup (T45)

`.github/workflows/observability-release.yml` runs `ops/observability/releases/run.ts` under `permissions: contents: read` with a serialized concurrency group (`observability-release-markers`, `cancel-in-progress: false`).

- **Triggers:** `workflow_dispatch` (explicit Render or Cloudflare Pages deploy/rollback verification) and a 15-minute `schedule` (bounded host reconciliation that covers host-initiated auto-deploys, dashboard deploys and rollbacks without a paid Render webhook).
- **Cross-run deduplication:** `.cache/observability-release-dedupe.json` is persisted via `actions/cache` and bounded by entry count (`500`) and TTL (`30d`) in `ops/observability/releases/dedupe.ts`. Keys use `platform/environment/service/deploymentId`, so repeated triggers for the same deployment emit nothing while same-SHA redeploys with a new deployment ID emit a fresh marker.
- **Secret and variable scopes:**
  - Repository variables (`vars`): `RENDER_RELEASE_TARGETS_JSON`, `PAGES_RELEASE_TARGETS_JSON`, `GRAFANA_OTLP_LOGS_ENDPOINT`.
  - Host read-only secrets (`secrets`): `RENDER_API_KEY` (Render read-only workspace key), `CLOUDFLARE_PAGES_API_TOKEN` (Cloudflare `Pages Read` token).
  - Telemetry write secret (`secrets`): `GRAFANA_OTLP_AUTH_HEADER` (scoped to `logs:write` only, kept separate from host read keys).
- **Best-effort behavior:** Marker delivery uses a bounded timeout (`3s`), rejects redirects (`redirect: 'error'`), never replays dropped records and runs with `continue-on-error: true` so a logging outage never fails or rolls back a deployment.

## Grafana Cloud collection

The Back runtime uses one remote application log route over OTLP. Keep Render stdout available locally and verify Render's external log forwarding is disabled for these services before enabling OTLP logs for the same Grafana destination. The trusted path uses an isolated Grafana Cloud OTLP gateway with a stack instance identity and a Cloud Access Policy token scoped to the required writes (`logs:write`, `traces:write`, `metrics:write` where enabled). Give query verification separate read access. Faro browser intake and Pages Function telemetry have distinct trust boundaries and are covered in the Pages notes. [Grafana Cloud OTLP endpoint](https://grafana.com/docs/grafana-cloud/send-data/otlp/send-data-otlp/) · [Cloud Access Policies](https://grafana.com/docs/grafana-cloud/security-and-account-management/authentication-and-permissions/access-policies/)

Grafana advertises 50 GB/month each for logs and traces, 10,000 billable metric series and 14 days of telemetry retention on Free. The Frontend product page lists 50,000 monthly Frontend Observability sessions and 10,000 monthly replay sessions. Keep replay disabled. Grafana's sign-up page lists 250,000 Frontend sessions. Confirm the tenant's actual limits in Cost Management and Billing before setting quotas. Use the rollout planning budgets of 35 GB each for logs and traces, 6,000 active series and 35,000 Faro sessions until account measurements are available. Frontend logs and traces can also count toward telemetry usage. [Grafana pricing](https://grafana.com/pricing/) · [Frontend product limits](https://grafana.com/products/cloud/frontend-observability/) · [Grafana sign-up allowances](https://grafana.com/get/) · [Frontend pricing and usage](https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/frontend-observability/)

| Live gate | Evidence still required |
| --- | --- |
| T46 collection and selectors | An authorized isolated Grafana stack or isolated data sources with OTLP and Faro intake, scoped write and query access, and a deployed Pages test route. Confirm synthetic API, worker, release, browser and proxy records, sampled and unsampled cases, labels and units across Loki, Tempo and Mimir, and session usage for sessionless Faro. This worktree had no provisioned isolated collector or tenant usage access. |
| T54 alert email | A deployment-supplied recipient address for an approved test mailbox, Grafana alerting access and a receipt check. Grafana Cloud supports its managed Email contact point without custom SMTP. Verify contact-point delivery, then grouped firing and resolved email for both P1 and P2. No test contact or authorized mailbox was supplied. [Grafana Email contact point](https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/configure-email/) |

## Local checks

- `npx --no-install tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/logger-env.test.ts` reported `tests 4`, `pass 4`, `fail 0`.
- `npm run build` ran `node ./node_modules/typescript-7/bin/tsc -p tsconfig.build.json` and exited 0.
