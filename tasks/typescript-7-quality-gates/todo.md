# Task checklist for TypeScript 7 and Scrapy quality gates

The [plan](plan.md) defines dependencies and checkpoints. The [rollout evidence](rollout-evidence.md) records verification, and the [cleanup baseline](baseline.md) lists the remaining findings. Paths below are relative to the repo named in each task. Runtime tasks with multiple named areas are repeatable slices. Split work into coordinated patches of roughly five files or fewer, with a scoped check at every commit.

## 1. Capture the parity ledger and baseline

- [x] Record the two Scrapy reference SHAs, both Neuton base SHAs, tool pins, exact command outcomes, and per-repo entry points.
- [x] Verify current builds, test counts/skips, audit counts, and existing Actions checks. Flag tool errors separately from rule findings.

**Dependencies** None. **Scope** Small. **Files** Rollout evidence in the initiative docs.

## 2. Prove Back's dual compiler

- [x] Reproduce TS 7 emits and TS 6 parser support using the exact Back pins and confirm the TS 7 build and both typecheck scripts address the aliased bin.
- [x] Compile a representative Nest injection conversion and execute it via the emitted artifact. Keep NodeNext ESM, source maps, and app/worker entry points.

**Verify** `npm ci`, `npm run compiler:version`, `npm run typecheck`, `npm run typecheck:test`, `npm run build`, and emitted-app smoke in a disposable environment. Record known code diagnostics before landing the final config. **Dependencies** 1. **Scope** Medium. **Files** `package*.json`, `tsconfig*.json`.

## 3. Prove Front's dual compiler

- [x] Resolve the TS 7 `baseUrl` error, assign browser, Node and auxiliary projects, and verify the TS 6 lint API reads its assigned project files.
- [x] Confirm browser, proxy, alias, test and worker resolution, and route the build and typecheck scripts through TS 7.

**Verify** `npm ci`, `npm run compiler:version`, `npm run typecheck`, `npm test`, and `npm run build`. Record code diagnostics from the converted graph. **Dependencies** 1. **Scope** Medium per config or lock slice. **Files** `package*.json`, `tsconfig*.json`, Vite/Vitest config if needed.

### Checkpoint after 1–3

- [x] Confirm both actual compiler binaries and TS 6 parser working sets. Record which trial failures still need code cleanup and maintain the existing build on mergeable heads.

## 4. Configure Back's static rules

- [x] Port Biome and ESLint rules. Give app, test, scripts and root tools explicit project coverage with the correct comment policy.
- [x] Keep the narrow `node:test` registration behavior and verify runtime value imports used by Nest.

**Verify** `npm run lint:eslint`, `npx --no-install biome check .`, and passing/failing rule fixtures. **Dependencies** 2. **Scope** Medium. **Files** `eslint.config.mjs`, `biome.jsonc`, supporting lint project config if needed.

## 5. Configure Front's static rules

- [x] Port Biome and ESLint rules, preserving React hooks, refresh and architecture rules. Confirm old and new React plugin rule coverage and TS alias resolution.
- [x] Verify production/test-only comment scope, HTML and Tailwind 3 formatting, PWA assets and existing `lint:fix` behavior. Retire Prettier after that comparison.

**Verify** `npm run lint:eslint`, `npm run check:tokens`, `npx --no-install biome check .`, alias/comment fixtures and `npm run build`. **Dependencies** 3. **Scope** Medium per tooling/config slice. **Files** Front ESLint and Biome config, package manifest/lock.

## 6. Map Back's entries and combined commands

- [x] Configure Knip for Nest server, worker, Drizzle/migrations, retained CLI and Node test entries. Capture true findings and preserve framework-owned files.
- [x] Wire `lint`, `lint:eslint`, `deadcode`, and `check:all` while preserving both existing typechecks and `verify`.

**Verify** `npm run deadcode` with known-entry and unused-export fixtures, plus `npm run check:all`. **Dependencies** 4. **Scope** Small. **Files** `knip.json`, `package.json`.

## 7. Map Front's entries and combined commands

- [x] Configure Knip for app, Pages route, Vite/Vitest, workers/PWA and tooling. Preserve use of the design-token checker.
- [x] Wire `lint:eslint`, `deadcode`, `check:all`, and `format`, while retaining existing `verify` and `lint:fix`.

**Verify** `npm run deadcode` with known-entry and unused-export fixtures, `npm run check:tokens`, and `npm run check:all`. **Dependencies** 5. **Scope** Small. **Files** `knip.json`, `package.json`.

### Checkpoint after 4–7

- [x] Confirm parity fixtures detect real violations. Capture independent baseline results with exit codes, project scopes and counts, even when the combined check stops at its first failure.

## 8. Port staged hooks and the diff helper

- [x] In each repo port staged formatting and ESLint with verified ordering and safe restaging. Preserve existing post-checkout behavior.
- [x] Add the AST-based `verify:diff` script and prove its advisory report against changed and untracked TS files.

**Verify** Lefthook validate/run, clean and failing staged fixtures, partial staging/add/delete/rename/space cases, `npm run verify:diff -- origin/main`, and runtime timing. **Dependencies** 4, 5. **Scope** Medium per repo. **Files** `lefthook.yml`, diff helper, `package.json`.

## 9. Add the baseline quality workflow

- [x] Per repo add the workflow with `quality-js`, audit, independent test/build and actionlint. Use reference event filters, npm caching/concurrency, timeouts and pinned Actions.
- [ ] Verify the Back service suite and Front token check in a GitHub-hosted run. The local suite outcomes are in the [cleanup baseline](baseline.md).

**Verify** `actionlint` with valid/invalid workflow cases, clean `npm ci`, built artifacts, service coverage/skips, and named PR outputs. **Dependencies** 6, 7. **Scope** Small per repo. **Files** `.github/workflows/quality-gates.yml` and existing harness only if CI integration requires adaptation.

## 10. Prove SAST and diff-integrity jobs

- [x] Add the pinned Opengrep and Orin jobs. Port safe-input and execution boundaries and exact base/head semantics.
- [x] Use inert, disposable cross-file flow and safe fixtures. Verify a deliberate suppression and weakened configuration are caught, plus failure handling for missing history and scanner errors.

**Verify** Opengrep cross-file scan with dataflow traces, Orin strict integration, and independent PR reports. **Dependencies** 9. **Scope** Small per repo. **Files** `.opengrep/rules.yml`, `.github/workflows/quality-gates.yml`.

### Checkpoint after 8–10

- [x] Verify staged-file behavior locally and record the initial install-script review finding.
- [ ] Validate optional check publication and runner behavior. Establish expected tool timings with hosted runs.

## 11. Convert Back's Nest and class syntax in slices

- [ ] For each domain, replace disallowed parameter properties with explicit fields while preserving initialization order and injection metadata. Fix explicit return gaps using the existing action semantics.
- [ ] Use type-only imports for types while keeping runtime decorator dependencies as values.

**Verify** TS 7 build plus focused Nest/controller/worker tests per slice. Exercise emitted JS. **Dependencies** 2, 4. **Scope** Medium per domain slice. **Files** Affected `src/` modules and focused existing tests.

## 12. Harden Back boundary contracts in slices

- [ ] First migrate existing schema behavior to Zod 4.6.7, then address environment, HTTP/config, third-party and untyped persistence/queue edges in dependency order.
- [ ] Keep existing persisted records, HTTP error mapping, cookies, transactions, lifecycle and retries working.

**Verify** `npm run typecheck:test`, relevant Node contract tests, and disposable PostgreSQL/Redis tests for affected paths. **Dependencies** 11 on the relevant domains. **Scope** Medium per boundary. **Files** Contract, persistence/client and corresponding test files.

## 13. Clear Back's remaining production and test diagnostics

- [ ] Finish typed fixtures, rejected promise handling, exhaustive cases, formatting and genuine unused exports within focused slices. Preserve test prose and test coverage.

**Verify** `npm run check:all`, focused `npm test` suites per batch, `npm run verify:diff -- origin/main`, and `npm run build`. **Dependencies** 6, 11, 12. **Scope** Medium per slice. **Files** Affected source, CLI and tests.

## 14. Clear Back's dependency audit

- [ ] Trace the locked direct and transitive findings per family. Remediate Drizzle, Nest and other affected packages with focused regressions, including the Zod upgrade from Task 12.

**Verify** `npm ci`, `npm audit --audit-level=high`, migration validation, contract tests and backend build. **Dependencies** 2; Zod verification after 12. **Scope** Small per family plus targeted tests. **Files** `package*.json` and affected fixtures.

### Checkpoint after 11–14

- [ ] Back passes the final TS 7 build, Nest bootstrap, full test/typecheck, isolated service cases and audit.

## 15. Harden Front's proxy and boundary contracts

- [ ] Add Zod 4.6.7 and validate untyped API, storage and worker data in domain slices. Preserve existing error recovery and supported persisted records.
- [ ] Verify Pages origin, cookie, error JSON, redirect, stream and cancellation behavior. Adjust scanner modeling where required by the real validated destination.

**Verify** `npm run typecheck`, targeted Vitest and Pages tests, `npm run verify:diff -- origin/main`, and `npm run build`. **Dependencies** 3, 5. **Scope** Medium per boundary. **Files** `functions/`, API/sync/worker modules, package manifest/lock and focused tests.

## 16. Clear Front's remaining feature and test diagnostics

- [ ] Resolve strict access/return, explicit predicates, casts, React promise handling, formatting, and true Knip findings in individual feature and test slices. Verify CSS and test semantics.

**Verify** `npm run check:all`, scoped Vitest, `npm run check:tokens`, `npm run verify:diff -- origin/main`, and `npm run build`. **Dependencies** 7, 15 on the relevant domains. **Scope** Medium per slice. **Files** Affected feature, component, test and asset files.

## 17. Clear Front's dependency audit

- [ ] Trace Router, Vite/Vitest, jsdom and affected transitive dependencies. Update each family in isolation and confirm routing, mock network setup, DOM tests and PWA build semantics.

**Verify** `npm ci`, `npm audit --audit-level=high`, affected routing/DOM tests, and `npm run build`. **Dependencies** 3. Coordinate compatible lockfile edits with 15. **Scope** Small per family plus targeted tests. **Files** `package*.json` and affected config/fixtures.

### Checkpoint after 15–17

- [ ] Front passes TS 7 typecheck and build, existing Vitest and design tokens, Pages behavior, and audit.

## 18. Verify both complete rollouts

- [ ] Run the full local and CI matrices. Verify pass and fail outcomes, correct compiler versions, push groups, PR cancellation, cold and warm lockfile caches, action pins, service coverage and 15-minute limits.
- [x] Run harmless and protected synthetic Antigravity cases locally and compare the workspace hook configuration with Scrapy.

**Verify** Linked CI runs and recorded tool outputs for both repos. Include exact tested heads and the final skip list. **Dependencies** 8–10, 13–14, 16–17. **Scope** Small. **Files** Rollout evidence.

## 19. Require the verified GitHub checks

- [ ] Require the seven verified statuses on each repo's `main`, with merge-queue event coverage if that feature is active. Preserve existing push verification and unrelated rules.
- [ ] Confirm GitHub blocks missing and failing checks and accepts an eligible PR with all checks green. Record both repo states in the tracking issue.

**Verify** Live GitHub rules plus disposable PR eligibility and the expected named statuses. **Dependencies** 18. **Scope** Small. **Files** Rollout evidence and GitHub settings.

## Scrapy #42 hardening tasks

Tasks 20–49 detail the open work in Tasks 11–19. Use the dependencies below to select the next slice, including when a boundary decoder and its constructor conversion land together. Keep earlier task numbers for the rollout record and check off their summaries when the linked hardening work meets the original acceptance criteria.

- Tasks 23–32 deliver Back runtime work from Tasks 11–12. Tasks 25, 32, 42 and 44 cover Back production and test cleanup from Task 13. Task 43 covers Back audit work from Task 14.
- Tasks 33–40 deliver Front contract work from Task 15, together with the verified Pages proxy change. Tasks 35, 41, 45 and 47 cover Front production and test cleanup from Task 16. Task 46 covers Front audit work from Task 17.
- Tasks 20–22 and 48 supply the baseline and hosted evidence for Tasks 9 and 18. Task 49 delivers Task 19.

For any repeatable task, select a single contract, test cohort or dependency family from the refreshed inventory. Keep each commit to roughly one to five related files, with its own test command and evidence. Each source batch runs the build, normal typecheck, scoped Biome and typed ESLint, the strict typecheck to check for new findings, the relevant runtime tests, `verify:diff` and pinned strict Orin against the preceding head. Use the existing ESLint package script to select the right config for each repo. Run the full PR diff at the checkpoints. Build and test results listed in the earlier rollout remain part of the evidence.

### Refresh the evidence

#### Task 20. Refresh the Back baseline

Run the gates independently at the current Back head and group actionable findings by domain, contract, and test layer. Compare with the original baseline and retain it as historical evidence.

**Acceptance criteria**

- [ ] Record the exact SHA, Node and compiler versions, strict diagnostic counts, ESLint rules, Biome classes, Knip entries, and high/critical audit paths.
- [ ] Separate rule findings, unsupported or unavailable tools, and runtime test failures. Record which service-backed tests actually ran.

**Verification**

- [ ] `npm ci` in a clean verification checkout if needed. Run `npm run typecheck:strict`, `npm run lint:eslint`, `npm run lint:biome`, `npm run deadcode`, `npm audit --audit-level=high`, and `npm run build` separately. Check the existing SAST report or rerun the checked-in command.

**Dependencies** None. Original tooling tasks 1–10 provide the commands.

**Files likely touched** `tasks/typescript-7-quality-gates/rollout-evidence.md`

**Estimated scope** Small.

#### Task 21. Refresh the Front baseline

Run the gates independently at the current Front head, grouping browser, Vite, Pages and test findings. Record the existing SAST fix as verified progress.

**Acceptance criteria**

- [ ] Record per-tool findings at the exact Front SHA, with parser errors, if any, distinguished from lint findings.
- [ ] Confirm the pinned SAST scan stays clean on the Pages proxy and capture normal build and design-token results.

**Verification**

- [ ] `npm run typecheck:strict`, `npm run lint:eslint`, `npm run lint:biome`, `npm run deadcode`, `npm audit --audit-level=high`, `npm run check:tokens`, and `npm run build`. Use Front’s pinned Opengrep workflow command.

**Dependencies** None. Original tooling tasks 1–10 provide the commands.

**Files likely touched** Back’s `tasks/typescript-7-quality-gates/rollout-evidence.md`

**Estimated scope** Small.

#### Task 22. Reproduce the full diff check

Run each repo’s exact PR diff-integrity command against its real base and log the outcome. Identify whether the previously observed Lefthook install-script review item is still the blocker. Use the same evidence pass to establish an Ubuntu baseline when the branches are published for implementation.

**Acceptance criteria**

- [ ] Record both the full-diff and latest-batch results, including the pinned command, base SHA and exact finding.
- [ ] Record a verified gate-preserving resolution or a named blocker. The final hosted sweep cannot pass while a strict finding remains.

**Verification**

- [ ] `npm run verify:diff -- <pr-base>` and the pinned workflow `orin --strict --no-color --base <pr-base>` in each repo. On a hosted baseline, record Back migration, catalog, billing and service results.

**Dependencies** 20, 21

**Files likely touched** Back’s `tasks/typescript-7-quality-gates/rollout-evidence.md`; both existing `.github/workflows/quality-gates.yml` as references

**Estimated scope** Small.

##### Checkpoint after Tasks 20–22

- [ ] Both branch heads have independently measured findings and a reproducible test baseline. The full PR diff and the known Back test failures have explicit entries in the evidence.

### Back validation foundation

#### Task 23. Migrate Back schemas to Zod 4

Pin Zod 4.6.7 and keep compatibility edits scoped to the schemas that need them. Inventory changed default, coercion, object-key, record and issue behavior before broad decoder work. Split any compatibility work beyond five files into pre-upgrade behavior tests or follow-on slices with a passing build at each commit.

**Acceptance criteria**

- [ ] Existing accepted inputs, defaults, coercions and environment startup still work; rejected inputs retain their public status/code/message/details where applicable.
- [x] The lockfile installs cleanly and the Zod advisory is gone or its remaining path is recorded.

**Verification**

- [x] `npm ci`, `npm run typecheck:test`, `npm test`, `npm run build`, `npm audit --audit-level=high`. Run the affected HTTP contract suites if schema behavior changes. See [rollout evidence](rollout-evidence.md) for the remaining audit and integration findings.

**Dependencies** 20

**Files likely touched** Back `package.json`, `package-lock.json`, `src/env.ts`, `scripts/logger-env.test.ts`; one affected schema per follow-on

**Estimated scope** Medium.

#### Task 24. Harden Back HTTP validation

Use a real request path to prove schema-based parsing and existing exception handling. Reuse current schemas, map failures to the current `AppError`/Nest response, and add a shared helper only when callers need the same behavior.

**Acceptance criteria**

- [ ] Valid requests retain behavior. Invalid requests preserve status, public error code, message, relevant detail paths and request headers.
- [ ] Unknown input is narrowed before use. Tests cover invalid input without raw validation internals in client responses.

**Verification**

- [ ] `npm run test:postgres -- scripts/error-handler.test.ts scripts/nest-http.test.ts`, `npm run typecheck:test`, `npm run build`.

**Dependencies** 23

**Files likely touched** Back `src/http/exception-filter.ts`, `src/http/request-context.ts`, one affected module `contracts.ts`, `scripts/error-handler.test.ts`, `scripts/nest-http.test.ts`

**Estimated scope** Medium.

#### Task 25. Prove a typed Back test fixture

Start with the existing HTTP test helper or a real stub in a single failing suite. Reuse injectable ports where available and make JSON decoding and presence checks type-safe. Keep assertions covering the same fields and error paths.

**Acceptance criteria**

- [ ] The representative test uses typed test input/output and checks each original condition. A false or missing value still fails in the intended case.
- [ ] Scoped ESLint and strict Orin pass. Ordinary test prose remains allowed.

**Verification**

- [ ] Run the selected file via `npm run test:postgres -- <test-file>`, `npm run typecheck:test`, and compare old and new assertions in the diff.

**Dependencies** 24

**Files likely touched** Back `scripts/support/httpClient.ts`, `scripts/support/fakeDb.ts` as applicable, one representative contract test

**Estimated scope** Medium.

##### Checkpoint after Tasks 23–25

- [ ] The existing schemas and public validation response mapping are exercised on Zod 4. The first production boundary and test helper have real callers and focused coverage.

### Back sync and billing

#### Task 26. Harden Back sync mutation

Use the real action contract to handle missing and unsupported actions, then finish `SyncService` field migration for that path. Decode raw persistence data only where it enters from an untyped boundary.

**Acceptance criteria**

- [ ] Nest injection and action authorization are preserved for missing, unsupported, and valid actions.
- [ ] Conflict, base-version handling, transaction boundaries and retry behavior match the existing contract.

**Verification**

- [ ] `npm run test:postgres -- scripts/document-sync.integration.test.ts scripts/sync-base-version.integration.test.ts`, `npm run build`.

**Dependencies** 24, 25

**Files likely touched** Back `src/modules/sync/contracts.ts`, `src/modules/sync/sync.service.ts`, `scripts/document-sync.integration.test.ts`, `scripts/sync-base-version.integration.test.ts`

**Estimated scope** Medium.

#### Task 27. Harden Back sync events

Finish the events controller strict fixes and narrow notification inputs before using them. Handle stream promises and cleanup on disconnect through the existing lifecycle.

**Acceptance criteria**

- [ ] Authorization, notification delivery, cancellation and listener cleanup are exercised against the Nest route and disposable PostgreSQL.
- [ ] Bad notification data follows the existing failure or discard path. No async callback rejection is left unhandled.

**Verification**

- [ ] `npm run test:postgres -- scripts/sync-stream.test.ts scripts/sync-events.test.ts scripts/incremental-sync.integration.test.ts`, `npm run build`.

**Dependencies** 26

**Files likely touched** Back `src/modules/sync/sync-events.controller.ts`, `src/modules/sync/postgres-sync-events.ts` if boundary changes are needed, `scripts/sync-stream.test.ts`, `scripts/sync-events.test.ts`

**Estimated scope** Medium.

#### Task 28. Harden the Paddle HTTP boundary

Decode the Paddle error envelope and one operation’s success response, starting from `paddleHttp.ts`. Apply the same decoder pattern to price, checkout or upgrade routes in separate slices where their schemas and failure behavior differ.

**Acceptance criteria**

- [ ] Valid payloads preserve existing values. Missing or malformed success payloads follow the existing operation failure path.
- [ ] Upstream status and safe error code behavior are preserved. Raw Paddle payloads and parser internals do not reach the public response.

**Verification**

- [ ] Start with `npm run test:postgres -- scripts/billing-prices.test.ts` or the chosen checkout/upgrade tests, plus `npm run build`.

**Dependencies** 23, 24

**Files likely touched** Back `src/modules/billing/paddleHttp.ts`, one of `paddlePrices.ts`, `paddleCheckoutApi.ts`, `paddleUpgradeApi.ts`, and the corresponding `scripts/billing-*.test.ts`

**Estimated scope** Medium per operation.

##### Checkpoint after Tasks 26–28

- [ ] Nest mutation and event tests pass, and one Paddle operation decodes its upstream responses with the existing error mapping.

#### Task 29. Verify billing settlement behavior

Reproduce the previously recorded worker settlement assertion against disposable PostgreSQL plus loopback Redis before modifying the worker. Work through one genuine failure at a time. Use a regression test for any confirmed defect and preserve the original assertion.

**Acceptance criteria**

- [ ] Classify the observed failure using a targeted run and Linux results when available.
- [ ] If a defect is confirmed, the existing redelivery/downgrade assertions pass after the targeted correction. If expected behavior is ambiguous, document the exact unresolved contract and continue independent tasks.

**Verification**

- [ ] `npm run test:postgres -- scripts/billing-worker-settlement.integration.test.ts scripts/billing-bullmq-retry.integration.test.ts` with isolated Redis, then `npm run build`.

**Dependencies** 20. Use the Linux baseline from 22 to compare local results when available.

**Files likely touched** Back `scripts/billing-worker-settlement.integration.test.ts`, `src/modules/billing/paddleWorker.ts` or the confirmed owning module

**Estimated scope** Small per fix.

#### Task 30. Clear Back billing return gaps

Resolve the eight last measured `TS7030` cases by billing operation. Decode webhook or queue data at the actual untyped boundary and make success, rejection and retry outcomes explicit where those paths intersect the diagnostics.

**Acceptance criteria**

- [ ] Each affected action explicitly returns or throws on every branch, with current HTTP status, idempotency, quota and retry behavior intact.
- [ ] All Back `TS7030` diagnostics are cleared when this task’s slices are complete.

**Verification**

- [ ] Run `npm run typecheck:strict`, `npm run build` and `npm run test:postgres -- <billing-test-files>` with isolated Redis for worker paths. Include `scripts/billing-webhook.integration.test.ts` for webhook changes.

**Dependencies** 28. For settlement behavior, 29.

**Files likely touched** Back `src/modules/billing/` entry, decoder and service for one operation; matching `scripts/billing-*.test.ts`

**Estimated scope** Medium per operation.

##### Checkpoint after Tasks 29–30

- [ ] Sync authorization, stream lifecycle and delivery are exercised. Paddle payload changes preserve existing errors, and settlement has a verified baseline or a specific failure to resolve.

### Back remaining production paths

#### Task 31. Harden Back identity contracts

Start with session and sign-in, then handle shop scope and Google response decoding as separate slices. Convert constructor fields with injection unchanged and use the existing auth and session contracts to verify behavior.

**Acceptance criteria**

- [ ] Session lifecycle, cookies, shop scope, OAuth recovery and rate-limit behavior remain covered for the affected action.
- [ ] The affected files have zero strict/type-aware lint findings. Constructor tokens, parameter positions and runtime imports are preserved.

**Verification**

- [ ] `npm run test:postgres -- scripts/nest-identity.test.ts scripts/nest-signin-limit.test.ts scripts/signin-limiter.test.ts` with isolated Redis for limiter coverage, plus emitted Nest smoke and `npm run build`.

**Dependencies** 24, 25

**Files likely touched** Back `src/modules/identity/` boundary, service and controller/guard for one action, `scripts/nest-identity.test.ts` or the matching sign-in suite

**Estimated scope** Medium per action.

#### Task 32. Finish Back domain production findings

Create one small commit per endpoint or boundary from the refreshed inventory. Start with shops and uploads where they support identity and sync. Then cover catalog/recipes, receipts, processing, remaining libraries and entry points, and residual analytics, inventory, orders or billing files. Use Drizzle types for typed results and validate raw SQL/JSON and queue payloads where they cross untyped edges.

**Acceptance criteria**

- [ ] Each completed slice preserves response shape, existing data, and affected transaction, queue, or storage behavior.
- [ ] Back production paths and entry points have zero remaining strict, ESLint and Biome findings after the final slice. Each inventory row has a verified commit or an explicit blocker.

**Verification**

- [ ] `npm run test:postgres -- <domain-test-files>`, `npm run typecheck:test`, `npm run typecheck:strict`, `npm run build`, and an emitted startup or dependency-resolution smoke for affected Nest paths.

**Dependencies** 24, 25. Use 26–31 where a slice crosses their contracts.

**Files likely touched** Back `src/modules/<domain>/` or `src/lib/`, the relevant `src/db/` or worker boundary, and one matching test file

**Estimated scope** Medium per endpoint or boundary.

##### Checkpoint after Tasks 31–32

- [ ] Back production strict and lint results are clear, and the emitted application exercises Nest HTTP and worker startup. The original completed constructor slices are included in regression coverage.

### Front HTTP transport

#### Task 33. Prove Front JSON response decoding

Pin Zod 4.6.7. Add a schema-requiring path in `api.ts` and convert one real leaf response, such as the Google availability or CSRF response. Keep an enumerated list of legacy generic callers for the later slices. Convert `ApiError` fields to keep the same constructor and values.

**Acceptance criteria**

- [ ] Valid success JSON is decoded from `unknown`, and malformed or mismatched JSON follows a tested client failure path.
- [ ] Error code, status, bounded details, retry timing, trace identifiers, cancellation, scope, credentials and auth/CSRF recovery remain covered.

**Verification**

- [ ] `npm ci`, `npm test -- src/lib/api.test.ts src/features/auth/auth.test.ts functions/api-proxy.test.ts`, `npm run build`.

**Dependencies** 21

**Files likely touched** Front `package.json`, `package-lock.json`, `src/lib/api.ts`, `src/lib/api.test.ts`, one leaf caller if needed

**Estimated scope** Medium.

#### Task 34. Make Front no-content calls explicit

Introduce an explicit no-content transport contract, then migrate existing `apiFetch<void>` callers by endpoint group. Verify status codes against the backend routes before choosing how empty success responses are handled.

**Acceptance criteria**

- [ ] No-content endpoints return `undefined` using their existing success semantics, and body-bearing endpoints cannot silently accept missing JSON.
- [ ] The migrated paths preserve retry/recovery behavior, and unexpected response bodies are handled deliberately under the verified endpoint contract.

**Verification**

- [ ] `npm test -- src/lib/api.test.ts` plus the affected shop/team/invitation tests, then `npm run build`.

**Dependencies** 33

**Files likely touched** Front `src/lib/api.ts`, one of `src/features/shops/shopTeamApi.ts`, `shopInvitationsApi.ts` or `shopsApi.ts`, and the matching tests

**Estimated scope** Medium per endpoint group.

#### Task 35. Prove a typed Front test fixture

Use one real MSW handler, factory or response reader to prove the shared pattern. Assert the shape the application uses and migrate the corresponding test without changing its scenario.

**Acceptance criteria**

- [ ] Typed fixtures match the real success and failure shapes. The migrated test keeps its original assertions and fails with invalid fixture input where applicable.
- [ ] Scoped ESLint, Biome and strict Orin pass while test prose remains supported.

**Verification**

- [ ] `npm test -- <fixture-consumer-test-file>`, `npm run typecheck`, `npm run build`, and review the diff’s assertion changes.

**Dependencies** 33

**Files likely touched** Front `src/test/mocks/handlers/`, `src/test/factories/` or `src/lib/api.test.ts`, one existing test

**Estimated scope** Medium.

##### Checkpoint after Tasks 33–35

- [ ] An existing Front caller uses a real decoder, explicit no-content calls are covered, and the existing API recovery and Pages proxy tests pass.

### Front auth and offline data

#### Task 36. Harden Front session responses

Migrate the session, renewal and account/auth responses in one endpoint at a time. Include the existing local session and request-scope behavior when testing the decoder.

**Acceptance criteria**

- [ ] Valid signed-in and signed-out states and the existing renewal and logout paths retain behavior.
- [ ] Malformed responses cannot create a valid-looking session or interfere with established cancellation and auth recovery.

**Verification**

- [ ] `npm test -- src/features/auth/auth.test.ts src/lib/api.test.ts`, `npm run build`.

**Dependencies** 33, 35. Use Back 31 only if an existing contract needs clarification.

**Files likely touched** Front `src/features/auth/auth.ts`, `src/features/auth/auth.test.ts`, one session schema or fixture

**Estimated scope** Medium per endpoint.

#### Task 37. Decode Front sync document responses

Migrate one document kind and one operation per slice through `documentsApi.ts` and its real caller. Use the same case to prove cached reads and the server response or retry branch.

**Acceptance criteria**

- [ ] Each migrated response is checked by document kind. Optimistic writes, conflict envelopes and the online/offline fallback retain their contracts.
- [ ] Missing or malformed data follows the existing recovery path or a tested error path, with no generic cast used as validation.

**Verification**

- [ ] `npm test -- src/features/sync/sync.test.ts src/features/sync/errors.test.ts` plus the affected wrapper’s test, then `npm run build`.

**Dependencies** 33, 35. Coordinate Back 26 for shared sync cases.

**Files likely touched** Front `src/features/sync/documentsApi.ts`, `src/features/sync/types.ts`, `src/features/sync/sync.test.ts`, one document API wrapper

**Estimated scope** Medium per operation.

##### Checkpoint after Tasks 36–37

- [ ] Auth recovery and one end-to-end document path pass with realistic response fixtures and targeted regressions.

#### Task 38. Harden Front persisted sync data

Decode IndexedDB documents or queue writes at their read boundary, one record kind per slice. Exercise the current cache and an older supported record form before removing unchecked access from the engine.

**Acceptance criteria**

- [ ] Previously supported records remain readable and pending offline changes remain recoverable across retry or reload.
- [ ] Stale and malformed entries have explicit handling. Tests cover conflicts, scope changes and affected live notifications.

**Verification**

- [ ] `npm test -- src/features/sync/sync.test.ts src/features/sync/merge.test.ts src/features/sync/liveSync.test.ts`, `npm run build`.

**Dependencies** 37

**Files likely touched** Front `src/features/sync/store.ts`, `src/features/sync/engine.ts`, `src/features/sync/sync.test.ts`, and the applicable record type

**Estimated scope** Medium per record kind.

#### Task 39. Harden Front upload responses

Decode presign and completion responses in separate slices, with tests for missing or malformed upload sources. Apply the same approach to the worker message boundary when moving through recipe photos.

**Acceptance criteria**

- [ ] Valid inputs preserve uploads, progress, cancellation, queued completions and retry behavior. Invalid response fields cannot start the wrong upload or silently drop a pending write.
- [ ] Worker messages are checked where consumed. Existing image/HEIC and recipe-photo fallback behavior remains covered.

**Verification**

- [ ] `npm test -- src/features/uploads/uploadSources.test.ts src/features/sync/recipePhotosSync.test.ts`, `npm run build` and confirm the Vite worker output for the worker slice.

**Dependencies** 33, 35. Use 38 for offline upload replay.

**Files likely touched** Front `src/features/uploads/uploadSources.ts`, `src/features/uploads/uploadsApi.ts`, `src/features/uploads/uploadSources.test.ts`, one decoder; `src/features/recipes/heicPreview.worker.ts` in its own slice

**Estimated scope** Medium per operation.

##### Checkpoint after Tasks 38–39

- [ ] Session recovery, sync and upload handling have real decoder coverage. Compatibility with existing persisted records and established retry behavior is proven.

### Front remaining production paths

#### Task 40. Finish Front endpoint decoding

Migrate the remaining typed calls by response contract. Cover shops/team/invitations, receipts/orders, recipe and photo APIs, inventory, analytics and billing. Remove the legacy success response cast after the last caller moves, keeping deliberate `unknown` for truly unstructured data only.

**Acceptance criteria**

- [ ] All typed success payloads have a real decoder and all no-body paths use an explicit contract. Active callers and fixtures match the preserved backend response shapes.
- [ ] React Query cache, disabled queries and error/retry behavior remain covered for each affected path.

**Verification**

- [ ] `npm test -- <domain-api-tests> src/lib/api.test.ts`, `npm run typecheck:strict`, `npm run build`; search for remaining generic transport casts at the final slice.

**Dependencies** 33–39 where contracts overlap

**Files likely touched** Front `src/features/<domain>/` schema and API wrapper, a colocated test, and the corresponding MSW handler when needed; final cleanup in `src/lib/api.ts`

**Estimated scope** Medium per endpoint.

#### Task 41. Finish Front production diagnostics

Work down the refreshed source inventory in feature-sized batches. Fix unchecked access, async event errors, unused or misleading narrowing, style and accessibility findings in the affected caller. Include root/Vite/Pages files when they own a finding.

**Acceptance criteria**

- [ ] All production projects pass strict checks and scoped lint once the final slice lands, with no change to design tokens, accessibility, or route/worker behavior.
- [ ] Earlier dialog, Sheet, error-boundary and sparse form fixes remain covered.

**Verification**

- [ ] `npm test -- <affected-tests>`, `npm run check:tokens`, `npm run typecheck:strict`, `npm run build`; include `functions/api-proxy.test.ts` if Pages changes.

**Dependencies** 40 per domain; independent component work can follow 21

**Files likely touched** Front `src/components/`, `src/pages/`, `src/lib/`, `functions/`, or build config, plus one existing test for the targeted path

**Estimated scope** Medium per UI or runtime path.

##### Checkpoint after Tasks 40–41

- [ ] Front has no unchecked transport response casts, all production paths meet the configured static checks, and key browser and Pages behaviors remain covered.

### Finish Back static checks and audit

#### Task 42. Clear remaining Back test diagnostics

Expand the typed fixtures through unit, contract, integration and CLI/support cohorts. Take up to five files from the refreshed rule inventory at a time and preserve direct assertions, coverage and test prose. Include first-party root tooling and CLI findings left by the production batches.

**Acceptance criteria**

- [ ] All Back files in the configured lint coverage have zero ESLint warnings/errors and zero blocking Biome diagnostics.
- [ ] No tests or assertion coverage are lost. Known local environment issues are confirmed with the hosted matrix or have a tracked fix.

**Verification**

- [ ] `npm run typecheck:test`, `npm run test:postgres -- <cohort-test-files>`, and scoped ESLint, Biome and strict Orin. Run the changed CLI with safe local inputs.

**Dependencies** 25, 26–32 for corresponding features

**Files likely touched** Back `scripts/support/`, `scripts/*.test.ts`, and first-party CLI/root scripts that own findings

**Estimated scope** Medium per test cohort.

#### Task 43. Clear Back dependency advisories

Clear the four dependency paths responsible for the five high and critical npm audit entries, then run one combined sanity check. Complete the steps below in order.

**Acceptance criteria**

- [x] The clean install succeeds with supported peer versions and current build/deployment entry points.
- [x] Audit has zero high/critical findings. Each closure records its dependency path and affected regression tests.

**Verification**

- [x] `npm ci`, `npm audit --audit-level=high`, `npm run db:validate`, `npm run build`, `npm run test:postgres -- <affected-tests>`.

**Dependencies** 20, 23. Can run alongside source cleanup once the lock is free.

**Files likely touched** Back `package.json`, `package-lock.json`, and only compatibility fixtures required by each family

**Estimated scope** Medium per family.

##### Task 43a. Verify the transitive lockfile update

**Acceptance criteria**

- [x] Review the existing uncommitted lockfile update. Confirm `cross-spawn` 7.1.2 under ESLint and Argon2’s `cross-env`, and `ws` 8.23.4 under `@google/genai`. Keep the two parent versions intact.
- [x] Confirm the critical `cross-spawn` and high `ws` entries are gone in `npm audit --json`.

**Verification** `npm ls cross-spawn ws --all`, focused ESLint on `src/lib/gemini.ts` and `src/modules/identity/password-hash.ts`, and `node --import tsx --test scripts/password-hash.test.ts scripts/gemini.test.ts scripts/gemini-boundary.test.ts`. The clean Windows install in 43d verifies the Argon2 native install path.

**Dependencies** 20, 23. **Files** `package-lock.json`. **Estimated scope** Small.

##### Task 43b. Align the Nest packages

**Acceptance criteria**

- [x] Update `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` and `@nestjs/testing` together to 12.7.6, preserving the testing package’s dev dependency classification.
- [x] `npm ls @nestjs/common @nestjs/core @nestjs/platform-express @nestjs/testing multer --all` resolves the aligned Nest versions and Multer 2.5.0. The Nest and Multer high entries are gone.

**Verification** `npm run build` and `node --import tsx --test scripts/nest-http.test.ts scripts/uploads-contract.test.ts scripts/media-uploads.test.ts`.

**Dependencies** 43a. **Files** `package.json`, `package-lock.json`, and compatibility files if the focused tests establish a need. **Estimated scope** Small initially.

##### Checkpoint after Tasks 43a–43b

- [x] Focused tests and Nest build pass. The audit no longer reports `cross-spawn`, `ws`, Multer or the Nest adapter at high severity or above.

##### Task 43c. Upgrade Drizzle ORM

**Acceptance criteria**

- [x] Use Drizzle ORM 0.45.4. Verify existing migrations against disposable PostgreSQL and preserve the deployed schema and transaction behavior.
- [x] Resolve any compile or runtime incompatibility in the owning persistence code, with focused coverage of the affected behavior. The high Drizzle ORM advisory is gone.

**Verification** `npm run typecheck:test`, `npm run build`, `npm run db:validate`, and `npm run test:postgres -- scripts/migrate.integration.test.ts` plus the tests for any affected persistence code.

**Dependencies** 43b. **Files** `package.json`, `package-lock.json`, and persistence files only if compatibility requires them. **Estimated scope** Small initially. Split any larger source changes by persistence area.

##### Task 43d. Run the combined backend sanity check

**Acceptance criteria**

- [x] From a clean install of the final dependency revision, `npm audit --audit-level=high` passes. Record any remaining moderate entries and the installed versions for all four dependency paths.
- [ ] Build, test typecheck and migration validation pass. Run the complete test suite against disposable PostgreSQL with isolated loopback Redis and capture test counts, skips, and any failures. (PostgreSQL suite completed; 4 Redis-backed cases skipped locally because Docker/Redis was unavailable and remain to be exercised with loopback Redis or CI `quality-test`.)
- [x] Run `npm run verify:diff -- a0c7187` and strict Orin on the same dependency diff. If the known worker-settlement assertion recurs, record the result and its pre-upgrade reproduction separately from any new failures. Identify which Redis cases ran so a skipped service check cannot count as a pass.

**Verification sequence** Run `npm ci`, `npm audit --audit-level=high`, `npm run typecheck:test`, `npm run build`, `npm run db:validate`, and `npm run test:postgres` with `NEUTON_TEST_REDIS_URL` set to the isolated loopback service. The PostgreSQL runner already includes the standard tests. Run the two diff checks and record the final revision, command outcomes and exceptions in `rollout-evidence.md`.

**Dependencies** 43a–43c. **Files** `rollout-evidence.md`. **Estimated scope** Small, plus test runtime.

#### Task 44. Prune Back unused exports

Run Knip after production and test callers settle. Verify each finding against Nest providers, worker/CLI entry points, migrations, dynamically loaded code and tests before removing it.

**Acceptance criteria**

- [ ] No Knip findings remain after proof of actual usage or removal. Existing worker, migration and CLI paths are exercised where implicated.
- [ ] Full `check:all`, tests, build and emitted application smoke pass.

**Verification**

- [ ] `npm run deadcode`, `npm run check:all`, `npm test`, `npm run test:postgres` with loopback Redis for the full service run, and `npm run build`.

**Dependencies** 32, 42, 43

**Files likely touched** Back files reported by Knip, up to five related files per commit

**Estimated scope** Medium per batch.

##### Checkpoint after Tasks 42–44

- [ ] Back’s full local verification passes. The final audit report and service/test evidence are recorded.

### Finish Front static checks and audit

#### Task 45. Clear remaining Front test diagnostics

Work through Vitest unit and integration cohorts, shared MSW handlers, colocated component tests and root test tooling. Reuse the verified typed fixture approach and keep the same behavioral assertions.

**Acceptance criteria**

- [ ] All Front files in configured lint coverage have zero ESLint warnings/errors and zero blocking Biome diagnostics.
- [ ] Tests retain their original coverage and fixtures reflect actual API behavior.

**Verification**

- [ ] `npm test -- <cohort-test-files>`, `npm run typecheck:strict`, and scoped ESLint, Biome and strict Orin.

**Dependencies** 35, 36–41 for corresponding features

**Files likely touched** Front `src/test/`, colocated `*.test.ts`/`*.test.tsx`, and relevant root test tooling

**Estimated scope** Medium per test cohort.

#### Task 46. Clear Front dependency advisories

Update one dependency family per change based on the refreshed audit. Keep Vite/Vitest and their worker pool compatible, verify Router and jsdom/parse5 paths separately where possible, and recheck `cross-spawn` and `ws` paths if they remain.

**Acceptance criteria**

- [ ] The clean install succeeds on supported versions, and audit reports zero high/critical findings.
- [ ] Routing, DOM/browser mocks, workers, Tailwind and PWA builds pass for the affected dependency family.

**Verification**

- [ ] `npm ci`, `npm audit --audit-level=high`, `npm test -- <affected-tests>`, `npm run check:tokens`, `npm run build`.

**Dependencies** 21, 33. Can run alongside source cleanup once the lock is free.

**Files likely touched** Front `package.json`, `package-lock.json`, affected Vite/Vitest config or fixtures when required

**Estimated scope** Medium per family.

#### Task 47. Prune Front unused exports

Run Knip after all callers and fixtures settle. Verify each finding against route/lazy loading, Pages, Vite/Vitest, service workers and dynamic imports before pruning.

**Acceptance criteria**

- [ ] No Knip findings remain and the affected entry points remain functional.
- [ ] Full `check:all`, Vitest, design tokens and Vite build pass.

**Verification**

- [ ] `npm run deadcode`, `npm run check:all`, `npm test`, `npm run check:tokens`, `npm run build`.

**Dependencies** 40, 41, 45, 46

**Files likely touched** Front files reported by Knip, up to five related files per commit

**Estimated scope** Medium per batch.

##### Checkpoint after Tasks 45–47

- [ ] Front’s full local verification passes. The final audit, Pages and Vite verification results are recorded.

### Hosted verification and enforcement

#### Task 48. Verify both PR matrices

Use the existing task 18 rollout matrix. Capture exact head and PR-base evidence for local/full-diff and all seven hosted jobs in both repos. Prove representative failing cases with isolated fixtures and verify the actual service coverage and test skips.

**Acceptance criteria**

- [ ] Both tested heads pass clean installs, local suites/builds and all seven hosted jobs, including the full PR diff under strict Orin.
- [ ] Back settlement, migration and catalog outcomes are verified on Linux. Document service exercise, expected fixture-only skips, and the existing workflow trigger and cache checks from Task 18.

**Verification**

- [ ] `npm run check:all`, full suites, `npm run build`, `npm audit --audit-level=high`, `npm run verify:diff -- <pr-base>`, plus the pinned Opengrep, actionlint and Orin commands. Record hosted run links.

**Dependencies** 22 resolved, 44, 47

**Files likely touched** Back `tasks/typescript-7-quality-gates/rollout-evidence.md`; existing GitHub workflow runs in both repos

**Estimated scope** Small for verification.

#### Task 49. Require validated merge checks

Follow existing Task 19 separately in each repo after verified hosted passes. Record ruleset evidence and merge eligibility under the cross-repo issue.

**Acceptance criteria**

- [ ] All seven job names are required on each `main`; prior protections and push verification are preserved.
- [ ] GitHub blocks missing or failing checks and marks a passing eligible PR correctly. If merge queues are enabled, the expected statuses arrive for merge-group events.

**Verification**

- [ ] Check the live rulesets and disposable PR outcomes, record evidence under #316, and close the rollout only after both repos meet the spec.

**Dependencies** 48

**Files likely touched** GitHub `main` rulesets in Back and Front; Back `tasks/typescript-7-quality-gates/rollout-evidence.md`

**Estimated scope** Small per repo.

##### Checkpoint after Tasks 48–49

- [ ] Both repositories show seven passing, required PR checks on `main`, with demonstrated failure behavior and retained push verification.
