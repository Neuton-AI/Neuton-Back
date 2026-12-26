# Task checklist for TypeScript 7 and Scrapy quality gates

The [plan](plan.md) defines dependencies and checkpoints. The [rollout evidence](rollout-evidence.md) records verification and remaining work. Paths below are relative to the repo named in each task. Runtime tasks with multiple named areas are repeatable slices. Split work into coordinated patches of roughly five files or fewer, with a scoped check at every commit.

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
- [ ] Verify production/test-only comment scope, HTML and Tailwind 3 formatting, PWA assets and existing `lint:fix` behavior. Retire Prettier after that comparison.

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

- [ ] In each repo port staged formatting and ESLint with verified ordering and safe restaging. Preserve existing post-checkout behavior.
- [x] Add the AST-based `verify:diff` script and prove its advisory report against changed and untracked TS files.

**Verify** Lefthook validate/run, clean and failing staged fixtures, partial staging/add/delete/rename/space cases, `npm run verify:diff -- origin/main`, and runtime timing. **Dependencies** 4, 5. **Scope** Medium per repo. **Files** `lefthook.yml`, diff helper, `package.json`.

## 9. Add the baseline quality workflow

- [x] Per repo add the workflow with `quality-js`, audit, independent test/build and actionlint. Use reference event filters, npm caching/concurrency, timeouts and pinned Actions.
- [ ] Verify the Back service suite and Front token check in a GitHub-hosted run. The local isolated PostgreSQL and Redis slice passed, and both existing CI workflows still cover pushes.

**Verify** `actionlint` with valid/invalid workflow cases, clean `npm ci`, built artifacts, service coverage/skips, and named PR outputs. **Dependencies** 6, 7. **Scope** Small per repo. **Files** `.github/workflows/quality-gates.yml` and existing harness only if CI integration requires adaptation.

## 10. Prove SAST and diff-integrity jobs

- [ ] Add the pinned Opengrep and Orin jobs. Port safe-input and execution boundaries and exact base/head semantics.
- [ ] Use inert, disposable cross-file flow and safe fixtures. Verify a deliberate suppression and weakened configuration are caught, plus failure handling for missing history and scanner errors.

**Verify** Opengrep cross-file scan with dataflow traces, Orin strict integration, and independent PR reports. **Dependencies** 9. **Scope** Small per repo. **Files** `.opengrep/rules.yml`, `.github/workflows/quality-gates.yml`.

### Checkpoint after 8–10

- [ ] Validate optional check publication and no hidden staging or runner failures. Establish expected tool timings. Note intentional initial guardrail and install-script changes in the foundation PR review.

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
- [ ] Run harmless/protected synthetic Antigravity cases locally and record proof that relevant rules, command names and status names match the reference.

**Verify** Linked CI runs and recorded tool outputs for both repos. Include exact tested heads and the final skip list. **Dependencies** 8–10, 13–14, 16–17. **Scope** Small. **Files** Rollout evidence.

## 19. Require the verified GitHub checks

- [ ] Require the seven verified statuses on each repo's `main`, with merge-queue event coverage if that feature is active. Preserve existing push verification and unrelated rules.
- [ ] Confirm GitHub blocks missing and failing checks and accepts an eligible PR with all checks green. Record both repo states in the tracking issue.

**Verify** Live GitHub rules plus disposable PR eligibility and the expected named statuses. **Dependencies** 18. **Scope** Small. **Files** Rollout evidence and GitHub settings.
