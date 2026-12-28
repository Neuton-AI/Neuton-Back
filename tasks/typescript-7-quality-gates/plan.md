# Implementation plan for TypeScript 7 and Scrapy quality gates

## Objective

Deliver the [spec](../../docs/spec/SPEC-typescript-7-quality-gates.md) in both Neuton repositories. The [capability map](../../docs/spec/CAPABILITY-MAP-typescript-7-quality-gates.md) defines the modules. The [task checklist](todo.md) is the ordered work list. GitHub tracks the cross-repo rollout on the Neuton-AI project. [Issue #316](https://github.com/Neuton-AI/Neuton-Back/issues/316)

## Architecture decisions

- Use the corresponding merged Scrapy repo as the baseline. Compare normalized tool settings and workflow steps and record exceptions in the [decision record](../../docs/spec/typescript-7-quality-gates/decisions.md).
- Verify the exact dual compiler mechanism early. The TS 7 binary owns production typechecks and emits. TS 6 owns ESLint's parser and AST tooling. Keep separate Nest test/build and Front browser/Vite/Pages project semantics.
- Use small repo-specific changes and separate manifest/lockfile updates from business behavior work. Do read-only compiler and dependency experiments in disposable environments. Land compatible modifications on coherent branch heads. Existing verification must still run on each mergeable head.
- Expose new statuses as informational during the cleanup. Enable auto-fix staged hooks after proving staging safety and after touched paths can pass the configured rules. Preserve current CI push coverage until equivalent coverage is demonstrated.
- Get all seven named statuses green and promote them to required checks per repo. Confirm both repositories before closing the cross-repo issue.

## Dependencies and delivery order

```text
Reference and baseline (1)
  ├── Back compiler and locks (2) ── Back lint, entries (4, 6) ── Back slices (11–14)
  └── Front compiler and locks (3) ─ Front lint, entries (5, 7) ─ Front slices (15–17)
                    Both tooling tracks ── staged checks and CI (8–10)
          Both cleanup tracks and enforced-check proofs (18) ── GitHub rules (19)
```

Numbers represent deliverables. Split runtime slices by cohesive domain, compiler diagnostic cluster, or dependency family when they exceed five files. Resolve repeated signature or field conversions through focused commits with one scoped test command per commit. Reuse current fixtures and support utilities.

### Checkpoints

| After | Checkpoint |
| --- | --- |
| 1–3 | Both exact compiler lanes can be reproduced. Front resolves aliases with the replacement config. Back proves emitted Nest injection with the chosen decorator and syntax settings. |
| 4–7 | Static rules, tests/production comment scopes, project assignments, and framework entries are verified. A per-tool baseline exists, with true failures visible. |
| 8–10 | Local staging safety and CI pass/fail behavior are demonstrated. Audit, SAST and diff checks report independently. |
| 11–14 | Back contracts, emitted build, database/Redis cases and audit are green. |
| 15–17 | Front runtime and mock contracts, design tokens, build and audit are green. |
| 18–19 | Both repos report green check results at verified heads. Required checks and retained push verification are confirmed. |

## Parallel work

Back and Front compiler, ESLint, and baseline measurement can proceed independently. After the compiler proof, CI setup and runtime diagnostic cleanup can overlap. Fix dependency groups one at a time within each lockfile. Coordinate shared API/error behavior before changing backend decoders and frontend fixtures for the same payload. Avoid overlapping format and type edits on a single branch or in the same staged file.

## Risks and responses

| Risk | Response |
| --- | --- |
| TS 7 stops on Front's old config or changes Native Preview/legacy compiler behavior | Prove project references and aliases with the exact pin. Execute config/build/test paths, and compare production resolution and Vite artifacts. |
| Nest injection compiles yet breaks at runtime | Preserve value imports, tokens and argument indices. Compare build output and run actual emitted bootstrap, controller and worker smoke tests. |
| Existing baseline lockfiles fail npm audit | Review direct and transitive paths per dependency family. Verify semver-major fixes with affected contracts. Record counts and skip policy. |
| Strict lint finds config assignment errors or frontend cycles missed by the resolver | Prove file project membership and a real alias cycle fixture before remediation. Preserve existing architecture rules and unused export detection. |
| Existing tooling reports UI CSS, generated code, or staging differences | Inventory actual first-party assets and generated files. Verify Tailwind/PWA build plus the exact staged and unstaged diffs. |
| Optional checks get treated as complete or required jobs stay pending | Confirm stable status names, passing and failing PRs, complete triggers, fork behavior as applicable, and required checks via GitHub. Confirm actual service execution and expected timeouts. |
| Large cleanup introduces behavior drift | Use existing contract tests and focused regressions at every batch. Keep branch changes small and preserve known-good outputs. If required checks need operational recovery, use the project's normal reviewed ruleset change with evidence. |

## Definition of done

Complete the [checklist](todo.md) and the standing Neuton Definition of Done. The rollout evidence includes exact commands, compiler versions, run links, the baseline and final counts, any intentional framework conversion, and the live required-status state in both repositories.

## Scrapy #42 hardening plan

The remaining #316 work follows the actual hardening sequence in [Scrapy-API #42](https://github.com/ScrapyInc/Scrapy-API/issues/42) and [merged PR #43](https://github.com/ScrapyInc/Scrapy-API/pull/43). Scrapy locked its checks, proved shared decoders, moved through production from boundaries to callers, migrated typed tests, and then cleared Knip and the full PR gate. [Scrapy-Dev PR #16](https://github.com/ScrapyInc/Scrapy-Dev/pull/16) supplies the browser and Pages reference. The detailed Neuton work list stays in [this repo’s checklist](todo.md#scrapy-42-hardening-tasks), with [#316](https://github.com/Neuton-AI/Neuton-Back/issues/316) as the single cross-repo tracker.

### Starting point

- Back at `8033f08` last measured 98 strict compiler errors, of which 90 were erasability errors and 8 were billing return-path errors. Analytics, inventory, orders and some sync constructors are already converted.
- Front at `6275e61` last measured 163 strict compiler errors. The fixed-origin Pages proxy passed the pinned Opengrep scan. Dialog, Sheet, error-boundary and sparse-form fixes are already committed.
- These are local branch heads. Re-measure ESLint, Biome, Knip, audit and test results per head rather than using the original counts as current figures. The earlier [baseline](baseline.md) and [rollout evidence](rollout-evidence.md) remain the historical comparison.

### Implementation decisions

- Keep the pinned TS 7 build and TS 6 ESLint lanes, strict compiler projects, production comment policy, allowed test prose, and the configured lint, audit, test, SAST and diff checks. Review any genuine tool compatibility change with a minimal reproduction and keep policy changes isolated from remediation.
- Back starts with its existing Zod schemas, HTTP failure mapping and a typed test fixture. Use Neuton’s Nest/Express controller and exception contracts, Drizzle result types, BullMQ queues and PostgreSQL event behavior. Validate raw query results, messages, upstream responses and stored JSON where their shapes are untrusted. Preserve injection metadata, error envelopes, persisted records, transaction scope and retry/idempotency behavior.
- Front starts with one schema-backed HTTP response and tested no-content handling. Extend that contract through auth, sync, IndexedDB, uploads and each remaining endpoint. Preserve cookies, session/shop request scoping, retry, cancellation, cached records and browser/worker behavior. Decode success and error payloads according to the current contracts.
- Introduce reusable test helpers at their first real use. Preserve direct assertions and scenario coverage. Run Orin against each batch and the real PR base. Keep focused lint and safe formatting changes with their owning path. Complete Knip after callers and fixtures settle.
- Use existing tests as the contract oracle. Record and test any intentionally changed handling of malformed data. If a proven defect has ambiguous product semantics, record the failing scenario and exact owner, then continue independent work. Production schema changes and changes to public HTTP contracts are outside the scheduled hardening.
- Keep package and lockfile updates isolated by dependency family. Verify manifest changes with a clean install. Use the current app contracts and runners in each repo. Scrapy's Fastify helpers, `ENDPOINTS.md` generation and raw `pg` wrappers are specific to its own stack.

### Execution order

```text
20 Back baseline ── 23 Zod ── 24 HTTP validation ── 25 test fixture
                              ├─ 26–27 sync
                              ├─ 28–30 billing
                              └─ 31–32 identity and other production paths
                        42 tests + 43 audit ── 44 Knip and local gate

21 Front baseline ── 33 JSON transport ── 34 no-content + 35 test fixture
                                    └─ 36–39 auth, sync and uploads
                                       └─ 40–41 endpoints and UI
                        45 tests + 46 audit ── 47 Knip and local gate

20 + 21 ── 22 full PR diff evidence
22 resolved + 44 + 47 ── 48 hosted verification ── 49 required checks
```

Back and Front can proceed independently after their respective baseline. Coordinate a shared response case only when the consumer’s expected behavior is unclear. Within each repo, keep shared transport and lockfile edits sequential. Independent UI, service or test cohorts can proceed once their required contract is stable. The checklist specifies the dependency per task.

### Task index

- **Refresh the evidence.** [20. Refresh the Back baseline](todo.md#task-20-refresh-the-back-baseline) · [21. Refresh the Front baseline](todo.md#task-21-refresh-the-front-baseline) · [22. Reproduce the full diff check](todo.md#task-22-reproduce-the-full-diff-check)
- **Back validation foundation.** [23. Migrate Back schemas to Zod 4](todo.md#task-23-migrate-back-schemas-to-zod-4) · [24. Harden Back HTTP validation](todo.md#task-24-harden-back-http-validation) · [25. Prove a typed Back test fixture](todo.md#task-25-prove-a-typed-back-test-fixture)
- **Back sync and billing.** [26. Harden Back sync mutation](todo.md#task-26-harden-back-sync-mutation) · [27. Harden Back sync events](todo.md#task-27-harden-back-sync-events) · [28. Harden the Paddle HTTP boundary](todo.md#task-28-harden-the-paddle-http-boundary) · [29. Verify billing settlement behavior](todo.md#task-29-verify-billing-settlement-behavior) · [30. Clear Back billing return gaps](todo.md#task-30-clear-back-billing-return-gaps)
- **Back remaining production paths.** [31. Harden Back identity contracts](todo.md#task-31-harden-back-identity-contracts) · [32. Finish Back domain production findings](todo.md#task-32-finish-back-domain-production-findings)
- **Front HTTP transport.** [33. Prove Front JSON response decoding](todo.md#task-33-prove-front-json-response-decoding) · [34. Make Front no-content calls explicit](todo.md#task-34-make-front-no-content-calls-explicit) · [35. Prove a typed Front test fixture](todo.md#task-35-prove-a-typed-front-test-fixture)
- **Front auth and offline data.** [36. Harden Front session responses](todo.md#task-36-harden-front-session-responses) · [37. Decode Front sync document responses](todo.md#task-37-decode-front-sync-document-responses) · [38. Harden Front persisted sync data](todo.md#task-38-harden-front-persisted-sync-data) · [39. Harden Front upload responses](todo.md#task-39-harden-front-upload-responses)
- **Front remaining production paths.** [40. Finish Front endpoint decoding](todo.md#task-40-finish-front-endpoint-decoding) · [41. Finish Front production diagnostics](todo.md#task-41-finish-front-production-diagnostics)
- **Finish Back static checks and audit.** [42. Clear remaining Back test diagnostics](todo.md#task-42-clear-remaining-back-test-diagnostics) · [43. Clear Back dependency advisories](todo.md#task-43-clear-back-dependency-advisories) · [44. Prune Back unused exports](todo.md#task-44-prune-back-unused-exports)
- **Finish Front static checks and audit.** [45. Clear remaining Front test diagnostics](todo.md#task-45-clear-remaining-front-test-diagnostics) · [46. Clear Front dependency advisories](todo.md#task-46-clear-front-dependency-advisories) · [47. Prune Front unused exports](todo.md#task-47-prune-front-unused-exports)
- **Hosted verification and enforcement.** [48. Verify both PR matrices](todo.md#task-48-verify-both-pr-matrices) · [49. Require validated merge checks](todo.md#task-49-require-validated-merge-checks)

### Back dependency upgrade and final sanity run

This extends [Task 43](todo.md#task-43-clear-back-dependency-advisories) on `feat/FB/n316-typescript-7-quality-gates`. It covers the five high and critical audit entries across four dependency paths. The initial baseline was `a0c7187`. The interrupted update already resolved `cross-spawn` 7.1.2 and `ws` 8.23.4 in the working lockfile. That diff is uncommitted and its focused checks still need confirmation.

| Order | Upgrade | Compatibility checks |
| --- | --- | --- |
| 43a | Verify the lockfile refresh for `cross-spawn` 7.1.2 and `ws` 8.23.4. Both fit the installed parent ranges. | Windows Argon2 install, password hashing, ESLint and Gemini boundary tests. |
| 43b | Align Nest `common`, `core`, `platform-express` and `testing` on 12.7.6. The adapter brings Multer 2.5.0. | Nest startup, HTTP contracts and presigned uploads. |
| 43c | Move `drizzle-orm` to 0.45.4. Retain the current Drizzle Kit version if migration validation and execution pass. | Build, test typecheck, migration validation and PostgreSQL-backed persistence. |
| 43d | Run the combined sanity check from a clean install at the final dependency revision. | Record audit, build, migrations, unit and service-backed results, with each skip and failure accounted for. |

Apply the dependency updates sequentially because they share the lockfile. Run focused checks before moving to the next update. Run the broad sanity check once after the updates converge. Use an isolated checkout for `npm ci` if Windows processes still hold the working checkout’s native modules open. Use disposable PostgreSQL and loopback Redis for integration tests, following the existing quality workflow. Docker was unavailable during the initial local probe. Verify Redis availability before counting queue tests as exercised.

Completion requires zero high or critical audit entries, successful install/build/migration validation, and no new failures in the combined run. Report the existing worker-settlement assertion separately if it reproduces at the unchanged baseline. The moderate advisories, strict TypeScript backlog and worker behavior investigation remain tracked independently.

### Risks and proof points

| Risk | Evidence required |
| --- | --- |
| The Zod major upgrade changes coercion, defaults, accepted input or public validation details | Verify representative input matrices and exact existing HTTP responses before shipping new decoders. |
| Hardening changes recovery behavior or loses offline data | Test older supported records, retries, optimistic changes, conflict paths, and route/request cancellation. |
| Nest starts with broken token or constructor metadata | Exercise emitted controller/worker startup with the existing tokens and parameter positions, plus disposable-service integration tests. |
| A helper or fixture weakens a test while making lint pass | Preserve each existing test condition, exercise malformed input, and run strict Orin per batch and on the full PR. |
| Existing rollout changes introduce a strict Orin install-script finding | Reproduce against the real PR base, record the exact rule and a verified resolution. Any unresolved finding blocks the final hosted checkpoint. |
| A service-bound case passes only by skipping or times out on Windows | Use disposable PostgreSQL and isolated loopback Redis, repeat the settlement/migration/catalog tests on Linux, and record each intentional fixture skip. |

### Completion

Both repos pass `npm run check:all`, the full applicable test suite, `npm run build`, `npm audit --audit-level=high`, `verify:diff`, Opengrep and strict Orin. Back additionally proves emitted Nest and service-backed behavior. Front additionally proves Pages, design tokens and Vite/worker output. All seven hosted jobs pass at the recorded heads before becoming required on `main`. Complete the original [rollout checklist](todo.md) and the standing Definition of Done.

## Open questions

The [decision record](../../docs/spec/typescript-7-quality-gates/decisions.md) resolves the planning choices. Remaining proof points concern deployed runtime compatibility, exact audit resolutions, CI service isolation, and ruleset verification. They are assigned to checklist tasks.
