# Observability & Logging baseline — T01 (Reproduce the current investigation)

**Issue:** #322 Neuton Observability & Logging rollout
**Task:** T01 — Reproduce the current investigation (baseline evidence only)
**Status:** Baseline captured; no application code changed.

## 1. Pinned revisions and runtimes

Captured in isolation from the paired worktree bases. No `.env` values, no secrets, no customer payloads are recorded here.

| Repository | Git revision | Branch (HQ base) | Worktree branch |
| --- | --- | --- | --- |
| Neuton-Back | `5a35a0487e060d18ed397f469a79177fe4f77cdd` | `feat/FB/n322-observability-logging` | `t3/w01-t01-reproduce-current-investigation` |
| Neuton-Front | `5ed1ec82f4a39dbe198cc6b732800fdba91eb4cb` | `feat/FB/n322-observability-logging` | (unchanged, read-only for T01) |

Pinned runtimes and key installed package versions (from `package.json` / `package-lock.json`, `node --version`, `npm --version`, `tsc --version`):

Neuton-Back (`Neuton-Back/package-lock.json`):
- Node: `v24.14.0`
- npm: `11.9.0`
- TypeScript compiler: `typescript-7` = `typescript@7.0.2` (root `typescript` also present at `6.0.3`); build/typecheck use `node ./node_modules/typescript-7/bin/tsc`
- tsx: `4.23.15`
- Nest: `@nestjs/common` `12.7.6`, `@nestjs/core` `12.7.6`, `@nestjs/platform-express` `^12.7.6`
- Pino: `9.14.0`; pino-loki: `3.0.0`; pino-pretty: `13.1.3`; pino-std-serializers: `7.1.0`
- BullMQ: `5.81.5`; ioredis: `5.11.1`
- postgres (driver): `3.4.9`; drizzle-orm: `0.45.4`; pg: `^8.13.1`
- zod: `4.6.7`

Neuton-Front (`Neuton-Front/package-lock.json`):
- TypeScript compiler: `typescript-7` = `typescript@7.0.2` (also `@typescript/typescript6` `6.0.2`)
- Vite: `6.4.3`; Vitest: `3.2.7`
- `@grafana/faro-web-sdk`: `2.12.1`; `@grafana/faro-web-tracing`: `2.12.1`
- React: `18.3.1`; zod: `4.6.7`

## 2. Focused test command results

Command run from `Neuton-Back`:
```
npx --no-install tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/nest-http.test.ts scripts/logger.test.ts scripts/worker.test.ts
```

Result: **tests 58, pass 58, fail 0, cancelled 0, skipped 0, todo 0** (duration_ms 42587.125).

Breakdown by file:
- `scripts/logger.test.ts`: 10 pass, 0 fail (normalizeArgs call shapes, Error-first argument, child context merge, dynamic context re-evaluation, level filtering, facade call shapes, adapter child bindings, resolveTransportKinds, multi transport fan-out, factory root cache/shutdown).
- `scripts/nest-http.test.ts`: 5 pass, 0 fail (credential body caps, Nest HTTP foundation, rate limiting, trusted proxies, unsupported body encoding).
- `scripts/worker.test.ts`: 43 pass, 0 fail (receipt/recipe processing, terminal failures, runJob paths, inventory lookup, supermarket search, job started/completed logging).

`npm run build` in `Neuton-Back`: **passed** (no emitted errors; `node ./node_modules/typescript-7/bin/tsc -p tsconfig.build.json`).

`Neuton-Front` was not modified and remains clean (no build/run executed for T01; read-only inspection only).

## 3. Integration skips

- `scripts/support/testEnv.ts` sets `NEUTON_SKIP_ENV_FILES='1'`, `NODE_ENV='test'`, deletes `GRAFANA_LOKI_USER`, `GRAFANA_LOKI_TOKEN`, `SEND_LOCAL_LOGS`, and substitutes placeholder URLs/keys when absent (UPSTASH_REDIS_URL `redis://localhost:6379`, R2 account/key/bucket, GEMINI_API_KEY).
- `testDatabaseUrl` is defined only when `DATABASE_URL` matches the disposable runner pattern `postgresql://neuton_test_runner:<48 hex>@127.0.0.1:<port>/neuton_disposable`; otherwise `skipWithoutDisposableDatabase = 'run npm run test:postgres'` and `DATABASE_URL` falls back to `postgresql://unused@127.0.0.1:1/unused`.
- Default `npm test` glob is `scripts/*.test.ts`; `*.integration.test.ts` files (Postgres/Redis dependent, e.g. billing upload quota/settlement/recovery, neuton-auth, db telemetry) are run only via `npm run test:postgres` (`tsx scripts/support/testPostgres.ts`) against a disposable database and isolated loopback Redis. They are skipped in the focused T01 suite above because no disposable Postgres/Redis was started (guardrail: no shared remote DB/Redis).
- No `.env` values are read by tests; `testEnv.ts` supplies synthetic placeholders only.

## 4. Current sinks (in isolation)

Neuton-Back — `src/lib/logger/`:
- `LoggerImpl` (`src/lib/logger/index.ts:62`) writes through a `Transport`; level gate `debug < info < warn < error < fatal`; `null` min level silences.
- `resolveTransportKinds` (`src/lib/logger/index.ts:175`): returns `['pretty', 'loki']` when `NODE_ENV === 'production'` or `SEND_LOCAL_LOGS`, otherwise `['pretty']`.
- `PrettyTransport` (`src/lib/logger/transports/pretty.ts`): pino-pretty to console (`colorize`, `translateTime`), always present.
- `LokiTransport` (`src/lib/logger/transports/loki.ts`): pino + `pino-loki` transport streaming to `GRAFANA_LOG_URL` with `basicAuth`/`Bearer` from `GRAFANA_LOKI_USER`/`GRAFANA_LOKI_TOKEN`, labels `{service, environment}`, batching interval 5s / maxBufferSize 10_000, `silenceErrors: false`.
- `MultiTransport` (`src/lib/logger/transports/multi.ts`): fans each line to every sink, isolates per-transport failures.
- Redaction shared (`src/lib/logger/transports/shared.ts`): `REDACT_PATHS = ['req.headers.authorization','req.headers.cookie','res.headers["set-cookie"]','password','*.password','*.token']`, `REDACT_CENSOR='[redacted]'`, `SERIALIZERS = {err: stdSerializers.err, req, res}`.
- Named loggers exported from `src/lib/logger/index.ts:240-242`: `apiLogger` (service `api`), `workerLogger` (service `worker`), `geminiLogger` (service `gemini`). Base attributes include `service`, `environment`, `version` (`APP_VERSION ?? GIT_SHA ?? 'dev'`), `pid`.
- Log context carries `requestId`, `traceId`, `entryPoint`; transport writes one Pino JSON line per call (pretty local, Loki remote when enabled).

Neuton-Front:
- `@grafana/faro-web-sdk` + `@grafana/faro-web-tracing` `2.12.1`.
- `initializeFaro` runs in `index.html:19-50` only when `VITE_FARO_COLLECTOR_URL` and `VITE_FARO_TOKEN` are present and the document is not a Google completion document; collector URL `= collector + '/' + collectorToken`; app name `Neuton-Front`, environment `import.meta.env.MODE`, version `VITE_APP_VERSION || 'dev'`; `beforeSend: prepareFaroItem`; console instrumentation disables DEBUG/TRACE/LOG/ERROR levels; instrumentations `getWebInstrumentations()` + `TracingInstrumentation()`.
- `reportRenderError.ts` (`src/components/ErrorBoundary/reportRenderError.ts`): pushes React render errors via `faro.api.pushError`, redacts page URL to origin + route pattern, drops `faro.tracing.fetch` and successful same-origin `/api/v1/` resources.
- `src/lib/api.ts:257` injects `x-trace-id` from `faro.api.getTraceContext()?.trace_id`; `responseError:318` reads `response.headers.get('x-trace-id')` into `ApiError.traceId`.

## 5. End-to-end synthetic upload map

1. Client (`Neuton-Front`): `src/features/uploads/uploadSources.ts:101` `uploadSources()` validates files, calls `apiFetchJson('/uploads/presign', ...)` (`src/features/uploads/uploadsApi.ts`), PUTs each file to `source.presign.uploadUrl`, then `apiFetchJson('/uploads/complete', { body: { uploadId } })` (`completeUpload`, line 283) and requires `result.queued === true`. Response schema `uploadCompleteResponseSchema` (`src/features/uploads/responseSchemas.ts:21`) includes `jobId: z.string().nullable()`.
2. Cloudflare Pages proxy: `Neuton-Front/functions/api-proxy.ts` `proxyApiRequest` forwards `/api*` to `VITE_API_BASE_URL` origin, deletes `host`, keeps `redirect: 'manual'`, and on proxy-error responses forwards upstream `retry-after` and `x-trace-id` headers (`proxyError`, line 33).
3. API (`Neuton-Back`): `src/http/application.ts` sets `req.requestId = randomUUID()` (line 78), `req.traceId = resolveTraceId(req.headers)` (line 79), `req.log = apiLogger.child({ requestId, traceId, entryPoint: 'http' })` (line 80), sets `X-Trace-Id` response header (line 85), logs `http_request_completed` on `res.once('finish')` (line 93), applies CORS `exposedHeaders: ['Retry-After','X-Trace-Id']` (line 141), global `ApiExceptionFilter` (line 209). Route handled by `UploadsController` → `UploadsService.complete` (`src/modules/uploads/uploads.service.ts:43`) → `UploadsPersistence.complete` → `completeDocument` (`src/lib/mediaUploads.ts:309`) which validates sources against storage metadata, refreshes the upload hold, sets `queuedAt`, calls `enqueueMediaJob` and returns `{ uploadId, receiptId, recipeId, queued, jobId }` where `jobId = mediaJobId(upload.id, quotaLeaseToken)` (`src/lib/queue.ts:60`, format `upload-${uploadId}-${quotaLeaseToken}`).
4. Queue: `src/lib/queue.ts` `enqueueMediaJob` adds to BullMQ queue `neuton-media` with `jobId = mediaJobId(...)` (dedup via `getJob` + retry on failed), default options `attempts: 2`, exponential backoff 3000ms; `QUEUE_OPTIONAL` degrades to `{ queued: false, jobId: null, reason: 'queue unavailable' }`.
5. Worker: `src/worker.ts` `startWorker()` creates `Worker<ReceivedMediaJob>` on `neuton-media`; `runJob` (`src/worker.ts:73`) validates kind, builds `jobLogContext` with `requestId: job.id, jobId: job.id`, runs `DocumentProcessingService.run` (`src/modules/processing/processing.service.ts:301`) → `claimReceiptGroup`/`claimRecipeGroup` (`processing.persistence.ts`) → `prepareReceipt`/`prepareRecipe` → extraction (`src/lib/gemini.ts`) → `saveReceipt`/`saveRecipe` → `processGroup` (`processing.persistence.ts:562`) which calls `settleUploadUsage` and sets `processedAt`. Terminal failures recorded via `recordTerminalFailure` (`processing.persistence.ts:301`) which matches the upload hold (`matchesUploadHold`), writes `errorMessage` capped to 1000 chars, releases the hold, clears `queuedAt`. Worker `completed`/`failed` handlers log `jobId: job.id`.

## 6. Inventory

### 6.1 Unsafe logger overloads & call sites

`src/lib/logger/types.ts:9-12` `LogFn` dual overload:
- `(message: string | Error, meta?: LogMeta): void`
- `(meta: LogMeta, message?: string): void`

`src/lib/logger/index.ts`:
- `write(level, first?: unknown, second?: unknown)` (line 88) accepts untyped args.
- `normalizeArgs` (line 45): when `first instanceof Error`, puts `err: first` into meta — raw `Error` object serialized by pino `stdSerializers.err` (stack, message).
- `toLogMeta` (line 28): `Object.fromEntries(Object.entries(value))` — arbitrary object spread accepted as meta; no validation, no byte bound.
- Transport `write` (transports/index.ts:13) takes `meta: Record<string, unknown>` untyped.

Call sites across `Neuton-Back/src/` using `apiLogger` / `workerLogger` / `geminiLogger` / `loggerFactory.create`:
- `src/lib/logger/index.ts:240-242` — factory roots `api` / `worker` / `gemini`.
- `src/http/application.ts:11,80` — `req.log = apiLogger.child({ requestId, traceId, entryPoint: 'http' })`.
- `src/index.ts:4,20,26,34` — `api_started`, `api_start_failed`, `api_shutdown`.
- `src/lib/gemini.ts:10,205,303` — `geminiLogger.child({ ...context, kind })`, `{ ...context, model, attempt }`.
- `src/modules/processing/processing.service.ts:14,170,250` — `workerLogger.child(jobLogContext(data, job))`.
- `src/modules/processing/processing.persistence.ts:22,286,343,546` — `committedLog`, `workerLogger.warn` (preview failed), `workerLogger` child (could not record terminal failure).
- `src/worker.ts:15,81,213,219,231,242,245,255,261,272,292,320,337` — job started/completed/failed, worker error, scheduler, billing sweep, shutdown.
- `src/lib/recipePhotoHeic.ts:4,131` — `workerLogger.warn`.
- `src/lib/supermarket/product-search.ts:3,24` — `apiLogger.warn` (supermarket search failed).
- `src/modules/identity/session.service.ts:12,92` and `src/modules/identity/identity.module.ts:3,76` — `apiLogger.warn`.

### 6.2 Raw / lease-bearing job IDs

- `src/lib/queue.ts:60` `mediaJobId(uploadId, quotaLeaseToken)` → `` `upload-${uploadId}-${quotaLeaseToken}` `` — the quota lease token is embedded in the BullMQ job ID.
- `src/lib/queue.ts:56` `EnqueueResult.jobId: string | null`; line 70 `const jobId = mediaJobId(...)`; line 74/77 returns `String(existing.id)` / `String(job.id)`.
- `src/lib/mediaUploads.ts:368` — `completeDocument` returns `jobId: mediaJobId(upload.id, quotaLeaseToken)` for already-processed uploads; line 370-377 enqueues with `traceId: input.traceId`.
- `src/modules/uploads/uploads.service.ts:66` — `complete` returns `jobId: result.jobId` in the public `CompletedDocumentDto`.
- `src/modules/uploads/contracts.ts:26` — `jobId: string | null` DTO field.
- `src/worker.ts:53-63` `jobLogContext` — `requestId: job.id`, `jobId: job.id` (BullMQ job id overwrites the HTTP requestId in the worker log context); line 214/221/233 log `jobId: job.id`.
- `src/modules/processing/processing.service.ts:45-55` `jobLogContext` — same `requestId: job.id, jobId: job.id`.
- Front consumes `jobId` in `src/features/uploads/types.ts:6` (`jobId: string | null`) and `src/features/uploads/responseSchemas.ts:26` (`jobId: z.string().nullable()`).

### 6.3 Header consumers

`X-Trace-Id` / `traceparent` / CORS exposed headers:
- `Neuton-Back` `src/http/request-context.ts:11-22` `resolveTraceId`: client `x-trace-id` accepted if matches `/^[A-Za-z0-9_-]{1,128}$/` (client can override trace id); else `traceparent` parsed (`[\da-f]{2}-([\da-f]{32})-...`, all-zero rejected); else `randomUUID()`.
- `Neuton-Back` `src/http/application.ts:85` `res.setHeader('X-Trace-Id', req.traceId)`; line 141 `exposedHeaders: ['Retry-After', 'X-Trace-Id']`; lines 162/179 rate-limit responses echo `traceId: res.getHeader('X-Trace-Id')`.
- `Neuton-Back` `src/http/exception-filter.ts:150` error responses include `traceId: request.traceId`.
- `Neuton-Front` `src/lib/api.ts:257` request header `x-trace-id` from Faro trace context; line 318 response header `x-trace-id` into `ApiError.traceId`.
- `Neuton-Front` `functions/api-proxy.ts:33` forwards upstream `retry-after` and `x-trace-id` on proxy errors.

### 6.4 Duplicate event/log owners

A single request can be logged by three independent owners:
1. HTTP finish log — `src/http/application.ts:93-111`: `event: 'http_request_completed'` on `res.once('finish')` (route, method, statusCode, durationMs, requestId, traceId).
2. Handler progress log — e.g. `src/modules/uploads/uploads.service.ts:53-60`: `event: 'upload_dispatch_completed'` (uploadId, queued).
3. Exception filter log — `src/http/exception-filter.ts:100-133` `logFailure`: `event: 'http_request_failed'` for status >= 500 (statusCode, errorCode, errorType, sqlState, pgTable/pgColumn/pgConstraint/pgRoutine, stackFrames).

Worker/processing also emit overlapping job-scoped events (`job started`, `job completed`, `job failed`, `document_processing_committed`, `recipe_conversion`) in `src/worker.ts`, `src/modules/processing/processing.service.ts`, `processing.persistence.ts` — separate from HTTP request completion.

### 6.5 Request ID handling

- Generated: `requestId = randomUUID()` per request in `src/http/application.ts:78`; `traceId = resolveTraceId(headers)` (client `x-trace-id` or `traceparent` trace-id or fresh UUID).
- Propagated: `req.log.child({ requestId, traceId, entryPoint: 'http' })`; echoed as `X-Trace-Id` response header; injected into `MediaJobData.traceId` via `completeDocument` (`src/lib/mediaUploads.ts:376`) and job log context.
- Overridden: client can supply `x-trace-id` (validated format) which becomes `req.traceId` — client-chosen trace identity is accepted by the API. In the worker, `jobLogContext` replaces `requestId` with `job.id` (BullMQ job id), so the worker log context no longer carries the originating HTTP `requestId`.
- Front: `x-trace-id` request header from `faro.api.getTraceContext()?.trace_id`; response `x-trace-id` captured into `ApiError.traceId`.

### 6.6 Integration test skips

See section 3. Summary: `scripts/*.integration.test.ts` files require disposable Postgres/Redis and are invoked only by `npm run test:postgres`; default `npm test` runs `scripts/*.test.ts` only. `testEnv.ts` exports `skipWithoutDisposableDatabase` (message `'run npm run test:postgres'`) when no disposable database URL is present. The T01 focused suite ran without Postgres/Redis (0 skipped, 0 failed) because the three named test files do not require a disposable database.

### 6.7 API cleanup fields (sentinel strings / storage keys logged)

- `src/index.ts:1-53`: builds app, `StorageCleanupDispatcher({ db, deleteObject, log: apiLogger, beforeDrain: expireStagedRecipePhotos })`; logs `api_started` (`event: 'api_started'`, port), `api_start_failed` (`event: 'api_start_failed'`), `api_shutdown` (`event: 'api_shutdown'`, signal).
- `src/lib/storageCleanup.ts`: `scheduleObjectDeletions(tx, { shopId, traceId, paths })` inserts into `storageObjectDeletions` including `traceId` (line 28) and `storagePath` (line 29); `StorageCleanupDispatcher.run` leases rows with `token = randomUUID()` (line 104); logs `storage_cleanup_dispatch_failed` (entryPoint `storage_cleanup`, errorType, errorCode), `storage_cleanup_deleted` (`event`, `attempt`), `storage_cleanup_retry` (`event`, `attempt`) with context `{ entryPoint: 'storage_cleanup', requestId: row.id, traceId: row.trace_id, shopId: row.shop_id }`.
- `src/modules/recipes/recipe-photos.persistence.ts`: `expireStagedRecipePhotos` (line 319) uses sentinel `traceId = 'recipe-photo-expiry'` (line 324 default) and calls `scheduleObjectDeletions(tx, { shopId, traceId, paths })` with raw and staged storage paths (lines 249-252, 499-503, 562-570, 652-656, 731-735, 766-770). Storage paths are therefore written into the cleanup table keyed by `traceId`.

## 7. Reconciliation of observed test records with dispatch result

The focused suite exercised the upload-relevant boundaries without a real upload:
- `nest-http.test.ts`: HTTP finish (`http_request_completed`) and failure (`http_request_failed`) records observed for `/api/v1/auth/*`, `/profile/password`, `/health`, `/failure`, `/validation`, `/conflict`; CORS `X-Trace-Id` echoed; client-supplied `x-trace-id` accepted and echoed; malformed `x-trace-id` (`invalid trace`) regenerated as UUID. Confirms requestId/traceId handling and the duplicate HTTP finish vs exception-filter log owners.
- `logger.test.ts`: 10 serializer/transport tests pass; confirms `normalizeArgs` call shapes, `err` binding for Error arguments, dynamic context re-evaluation, `resolveTransportKinds` (pretty + loki in production/SEND_LOCAL_LOGS), multi-transport fan-out and failure isolation, factory root caching and idempotent shutdown.
- `worker.test.ts`: 43 tests pass; logs observed for `job started` / `job completed` / `job failed` with `jobId: job.id` and `requestId: job.id` (worker overwrites HTTP requestId with BullMQ job id), `document_processing_committed` (event, items count, recipeId, hourlyLaborCost), `recipe_conversion` (outcome, reason), terminal failure writes (`errorMessage` capped), `could not record terminal failure` when DB state is unavailable.

Counts reconciled: 58 total pass / 0 fail across the three files; no record contradicted the dispatch result — upload flow (presign → storage PUT → complete → enqueue with `mediaJobId(uploadId, quotaLeaseToken)` → worker runJob → processing persistence → quota settle/terminal failure) matches the observed job-scoped logs. No secrets, raw customer payloads, or `.env` values were stored; only event names, field names, and counts are recorded above.

## 8. Deliverable and change summary

Owned write path: `Neuton-Back/ops/observability/baseline.md` (new file).
- New env vars: None
- New DB migrations: None
- Dependency changes: None
