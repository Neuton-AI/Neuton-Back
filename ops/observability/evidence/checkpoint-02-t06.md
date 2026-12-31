# T06 final log output and Checkpoint 02

Neuton #322 W03 T06 was verified from Back base c3f4a1af0a27be49e4e8f78638c10ee9252bf758 and Front base eb8ac92508804917695540e9c8e4db71fe8140bc. Both worktrees were clean on feat/FB/n322-observability-logging. Verification used Node v24.14.0 and npm 11.9.0 on Windows with the existing dependencies.

## Output boundary

- Logger.event combines the service-owned identity with explicitly supplied server context. It validates that envelope using T04 and then applies the final redaction policy. Required operations must appear in the reviewed vocabulary. Unrecognized optional stages, models, diagnostic codes, types and frames are removed. Rendered event names come from the closed event schema or the reviewed legacy vocabulary.
- The T04 application envelope is capped at 8,192 UTF-8 bytes, 256 characters per string, 20 elements per array and four levels of nesting. The logger also checks the redacted application record against the byte cap before writing to either sink. Pino adds timestamp, level and process ID framing. Existing Loki labels and batching remain in use.
- T05 supplies bounded diagnostics. The final pass permits five causes, up to 20 relative application frames, approved classification codes and SHA-256 fingerprints. File names must resolve to application source or source maps. Stack symbols, exception text and SQL text stay out of the record.
- The compatibility path projects known codes, counts and finite attributes. Child bindings can carry an approved kind and attempt. Legacy identity fields, dynamic bindings, raw messages and arbitrary metadata cannot enter the record. Unmapped calls use legacy_log. HTTP responses still carry the correlation header for their callers. The logger exports server-owned IDs through the typed context only.
- The Loki client can include response bodies in its own stderr diagnostics. Its free-form error output is disabled. The facade and Loki worker failure handler emit fixed messages on delivery failures.

## Remaining producer inventory

| Producers to convert | References | Fields that require conversion |
| --- | --- | --- |
| HTTP and startup | src/index.ts, src/http/application.ts, src/http/exception-filter.ts | Move completion and failure to typed variants with server-owned request context and a reviewed route. |
| Authentication and shop selection | src/modules/identity/auth.controller.ts, identity.module.ts, session.guard.ts, session.service.ts, shop.guard.ts, src/modules/shops/shops.controller.ts | Replace legacy identity bindings and session events with approved outcomes and authorized context. |
| Worker and document processing | src/worker.ts, src/modules/processing/processing.service.ts, processing.persistence.ts, src/modules/uploads/uploads.service.ts | Replace queue IDs and request aliases with safe per-execution context. Take diagnostics and counters from reviewed outcomes. |
| Extraction and remote dependencies | src/lib/gemini.ts, src/lib/recipePhotoHeic.ts, src/lib/supermarket/product-search.ts | Use dependency variants for provider, model, method and retry details. OCR, item content and upstream payloads are excluded by the compatibility projection. |
| Scheduled work and storage | src/lib/storageCleanup.ts, src/modules/billing/billingSignals.ts, src/worker.ts | Use scheduled and cleanup variants. Supply run IDs instead of cleanup row IDs and legacy trace aliases. |
| Domain mutations and audit | src/lib/domainAudit.ts, src/modules/categories/categories.service.ts, src/modules/orders/orders.audit.ts, orders.service.ts, src/modules/receipts/receipts.service.ts, src/modules/recipes/recipe.service.ts, src/modules/shops/shops.service.ts | Use approved operation outcomes and independent audit-failure events. |
| Sync | src/modules/sync/sync.service.ts, sync-events.controller.ts | Convert retry, commit-effect and listener events to typed sync outcomes. |

## Local verification

The local collector received an approved document-processing event and a sanitized legacy cleanup event with simulated credentials. The document event carried itemCount 11, INTERNAL_ERROR, a known root and two omitted causes. The five SQLSTATEs were 42001, 42002, 42003, 42004 and 42007. Both output paths retained a stack frame for src/lib/errors.ts. The two rejected typed records, the session and lease markers, synthetic SQL, error text, child context, and accessor markers were absent from stdout, stderr and the decoded Loki capture. The rejected accessor was never called. An HTTP 400 response containing a synthetic marker exercised the Loki client error path.

| Check | Result |
| --- | --- |
| Pinned baseline | Pretty stdout reproduced the synthetic lease-bearing ID and raw error message. |
| Focused logger, contract, diagnostics and local transport tests | 30 passed, 0 skipped. |
| Same two sink tests with compiled logger modules and source maps | 2 passed, 0 skipped. |
| Back build and TypeScript checks | Build, typecheck, typecheck:test and typecheck:strict passed with TypeScript 7.0.2. |
| Back lint | Passed. Biome reported the existing noStaticOnlyClass warning in src/modules/identity/identity.module.ts. |
| Back npm test | 565 passed, 0 failed, 124 skipped. The skips were 121 disposable PostgreSQL cases, two Redis cases and one optional rotated HEIC fixture. |
| Affected disposable PostgreSQL tests | 8 passed and 0 skipped across authentication, Google callback, catalog, billing reconciliation, storage cleanup and processing. The run took approximately 99 seconds. Session actions, cleanup retries and post-commit logs retained their business behavior. |

The full backend suite took approximately 141 seconds and the focused suite took approximately 12 seconds in concurrent local runs. Front was outside the change set. The application required no new environment variables, dependencies or migrations. The test receiver, synthetic credentials and disposable database were local to verification.

Owner review is pending before dependent work advances.
