# TypeScript 7 and quality gate rollout evidence

Both repositories use the local branch `feat/FB/n316-typescript-7-quality-gates`. The project board tracks the combined rollout as **In Process**. [Neuton-Back #316](https://github.com/Neuton-AI/Neuton-Back/issues/316)

## Reference and base revisions

| Repository | Revision | Evidence |
| --- | --- | --- |
| Scrapy-API | `031b947` | [Merged reference](https://github.com/ScrapyInc/Scrapy-API/pull/43) |
| Scrapy-Dev | `61ff457` | [Merged reference](https://github.com/ScrapyInc/Scrapy-Dev/pull/16) |
| Neuton-Back | `2a42bd26f5536132f197c0e8e3844a0ee7b58b2a` | [Green main CI baseline](https://github.com/Neuton-AI/Neuton-Back/actions/runs/51669547188) |
| Neuton-Front | `94cba6d19049b4c787a122326c053a71fa5b1e0e` | [Green main CI baseline](https://github.com/Neuton-AI/Neuton-Front/actions/runs/51669573556) |

## Compiler and verification

| Check | Neuton-Back | Neuton-Front |
| --- | --- | --- |
| Local verification runtime | Windows, Node 24.14.0 and npm 11.9.0 | Windows, Node 24.14.0 and npm 11.9.0 |
| App compiler | `typescript-7` aliases `typescript@7.0.2` | `typescript-7` aliases `typescript@7.0.2` |
| Lint and AST compiler | `typescript@6.0.3` | `npm:@typescript/typescript6@6.0.2`. This package reports compiler API version `6.0.3`. |
| Clean compiler install and app build | `npm ci`, `npm run typecheck`, `npm run typecheck:test` and `npm run build` passed. The emitted API booted and resolved the category controller, service and persistence providers. | `npm ci`, `npm run typecheck` and `npm run build` passed after splitting browser, Vite/Vitest and Pages Functions compiler projects. Vite emitted the HEIC worker and PWA service worker. |
| Existing suite | `npm run verify` passed on base. After the compiler upgrade, `npm test` passed 541 tests and skipped 124 service-bound cases. Nine focused catalog tests passed after the first Nest conversion. A full local `test:postgres` + Redis run executed 665 tests (661 passed, 1 HEIC-fixture skip, 2 failed, 1 timeout; see [baseline.md](baseline.md)). | `npm run verify` on base and an early upgraded run had two dialog flakiness failures; the latest full Vitest run passed all 90 files (886/886 tests) and `npm run check:tokens` passed. |
| Focused integration | The disposable PostgreSQL harness passed the Nest catalog test. Five tests passed with zero skips across catalog, billing retry and both sign-in limit suites when run with the pinned Redis container on a loopback port. | All 122 sync and Pages proxy tests passed after the ESLint update. The existing lint command passed with one pre-existing React Hooks warning, and the design-token check passed. |

The category conversion retains the injection tokens, optional dependency, default database and parameter order. An emitted-app smoke test verified the injected instances and the unauthenticated categories route. The remaining constructor conversions and Scrapy compiler flags are tracked in the checklist.

The Front compiler required a config-relative alias and an explicit annotation using the existing `DocumentData` type. The ESLint upgrade also required attaching the original error as `cause` in three sync error wrappers. Their existing messages and error classes remain the same.

## Local quality baselines

Full per-rule and per-package cleanup tables are in [baseline.md](baseline.md). Summary at `3b47906` (Back) and `b84ccb3` (Front):

| Command | Neuton-Back | Neuton-Front |
| --- | --- | --- |
| `npm run typecheck:strict` | 114 errors (106 `TS1294`, 8 `TS7030`) | 177 errors (88 `TS18048`, 44 `TS2532`, 12 `TS2322`, 11 `TS2345`, 8 `TS1294`, 14 other) |
| `npm run lint:biome` | 1,004 errors, 14 warnings, 15 informational | 924 errors, 65 warnings, 7 informational |
| `npm run lint:eslint` | 2,963 errors and 22 warnings across 344 files, with zero parser errors | 1,443 errors and 32 warnings across 392 files, with zero parser errors |
| `npm run deadcode` | 2 unused files, 45 unused exports, 18 unused exported types | 1 unused file, 41 unused exports, 25 unused exported types |
| `npm audit --audit-level=high` | 1 critical and 5 high | 4 critical and 4 high |
| Opengrep `2.2.0` (`quality-sast`) | 0 findings, 0 errors (344 files, interfile depth 8) | 1 finding (`functions/api-proxy.ts:63`), 0 errors (322 files, interfile depth 16 & 32) |
| Orin `0.2.0` (`quality-diff-integrity`) | 0 weakened guardrails; 1 install-script review note (`lefthook@2.3.3`) | 0 weakened guardrails; 1 install-script review note (`lefthook@2.3.3`) |
| `npm run check:all` | Stops at the Biome findings with exit code 1 | Stops at the Biome findings with exit code 1 |

The scans use Biome `2.6.12` and Knip `6.57.0` in both repos. Back enables Biome's Nest parameter-decorator parser option (`95aecda`, clearing 261 parse errors) and uses ESLint `10.14.0` with typescript-eslint `8.72.1`. Front uses ESLint `10.17.0` with typescript-eslint `8.77.0`, React Hooks `7.1.1` and TypeScript import resolver `4.4.6`. Both use the Scrapy pins for the ESLint comments, import, security and SonarJS plugins.

Biome recognized the Tailwind directives in the Front stylesheet and preserved them during formatting. The three legacy `@tailwind` declarations in `src/index.css` have a file-specific allowance. Biome skips the vendored `public/flags` pack. After verifying identical HTML, inline script, and compiled Tailwind CSS output, Prettier was retired from Front (`118f841`) while keeping `lint`, `lint:fix`, and `format` intact.

The typed ESLint fixtures distinguish production prose from test prose and catch explicit predicates, casts and TypeScript suppression directives. Front detected an import cycle across the `@/` alias using its TypeScript project references. Knip debug output confirmed the API, worker, migration, browser and Pages entry points. The unused-export fixture reported the unused symbol and followed the imported one. Back's Knip config accounts for the Poppler system binary and the HEIC module resolved through `createRequire`.

`npm run verify:diff -- origin/main` ran on both branches with 0 findings and exit code 0. Isolated Git fixtures confirmed that changed lines, renamed paths with spaces and untracked files produce findings while deleted files and pre-existing findings on untouched lines do not.

Lefthook `2.3.3` passed `lefthook validate`, `hooks:install`, and Windows staging-safety tests in both repos (filenames with spaces, partial staging, formatting conflicts preserving both staged and unstaged versions, and preserving the existing `post-checkout` hook hash). The Antigravity workspace hook matches Scrapy's and passed synthetic allow/deny verification.

## GitHub reporting

Both repositories define all seven Scrapy-parity workflow jobs in `.github/workflows/quality-gates.yml`: `quality-js`, `quality-dependency-audit`, `quality-sast`, `quality-test`, `quality-build`, `quality-workflow-lint`, and `quality-diff-integrity`. Actionlint `1.7.12` accepted all workflows in both repos (exit 0) and rejected an invalid-step fixture. Opengrep `2.2.0` passed cross-file taint fixtures and failed on invalid rule configs; Orin `0.2.0` caught synthetic suppressions and weakened compiler configs and reported 0 weakened guardrails on both branches (`3b47906` in Back and `b84ccb3` in Front). Front's `quality-test` includes `npm run check:tokens`, and Back's `quality-test` requires the Redis service port for `npm run test:postgres`.

The existing CI workflows remain intact alongside `quality-gates.yml`. Remaining work in [todo.md](todo.md): strict compiler/lint/SAST cleanup (Tasks 11–13, 15–16), dependency audit remediation (Tasks 14, 17), GitHub-hosted workflow verification (Tasks 9, 18), and required-check branch protection on `main` (Task 19).

## Scrapy #42 hardening increments

| Repository | Commits | Verification |
| --- | --- | --- |
| Neuton-Back | `f443484` converts upload injection fields and pins the signed-download HTTP response. `1611617` converts the receipt controller and service fields while retaining the optional providers. | Test typecheck and build passed. The local suite passed 542 tests with 124 skips before the receipt increment. The final focused disposable-PostgreSQL run passed all 10 tests with zero skips. |
| Neuton-Front | `d2ab411` pins Zod 4.6.7 and decodes the signed-download response. `ca30d15` verifies 204 responses for shop-team role changes, member removals, and invitation cancellation. | Build, design tokens, and all 903 tests passed. Two UI timing tests failed with default Vitest concurrency and passed in both focused and full runs with `--maxWorkers=2`. |

Both repositories passed the staged Biome and ESLint hooks for these increments and `npm run verify:diff -- origin/main`. Strict Orin still exits 1 on both full branch diffs for the Lefthook 2.3.3 install script.

| Remaining local gate | Neuton-Back | Neuton-Front |
| --- | --- | --- |
| Strict compiler | 90 errors, down from 98. There are 82 non-erasable syntax diagnostics and 8 missing return-path diagnostics. | 163 errors. These include 124 possibly undefined values, 22 assignment or argument type errors, and 8 non-erasable syntax diagnostics. |
| Audit at high threshold | 4 high and 1 critical after the Zod upgrade | 4 high and 4 critical |

Back pins Zod 4.6.7. GUID validation retains the existing UUID-shaped IDs, and the request parser preserves the tested HTTP validation details for malformed and missing fields. Recipe defaults apply on creation. Recipe edits preserve omitted values, password limits still count UTF-16 units, and the timestamp schema keeps the previously accepted precision and offset syntax. A clean install in an isolated directory deduplicated Zod to 4.6.7, and the audit lists no Zod advisory.

The build and test typecheck passed. The standard suite passed 545 tests with 124 skips. The disposable PostgreSQL suite exposed a password regression, which passed after restoring UTF-16 limits, and a worker settlement assertion that also fails on pre-upgrade commit `feaa380` with Zod 3. Four Redis tests and one HEIC fixture test were skipped in the PostgreSQL suite. The final focused checks passed, including startup validation, signed downloads, and URL parsing that retains the supplied text.

Front's response helpers use the existing transport for cookie and request scoping, cancellation, and recovery. The JSON helper requires a present response body. The no-content helper relies on the transport's existing behavior of returning `undefined` for 204. Three explicitly typed no-content callers remain in shop deletion, invitation read, and invitation decline. The remaining generic JSON callers can be enumerated with `rg -n 'apiFetch<' src --glob '*.ts' --glob '!*.test.ts'`.

## Back dependency audit remediation (Task 43)

Completed on `feat/FB/n316-typescript-7-quality-gates` across commits `e54a31b`, `ea9280e`, and `8c77628` (base `a0c7187`):

| Dependency path | Final version | Notes |
| --- | --- | --- |
| `cross-spawn` (via `eslint@10.14.0`, `argon2@0.44.0` → `cross-env@10.1.0`) | `7.1.2` | Cleared critical Windows command/argument injection advisories; parent versions unchanged. |
| `ws` (via `@google/genai@1.52.0`) | `8.23.4` | Cleared high WebSocket memory-exhaustion advisory; parent version unchanged. |
| `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `@nestjs/testing` → `multer` | `12.7.6` → `multer@2.5.0` | Cleared Nest adapter and Multer high advisories. Updated `src/http/exception-filter.ts` to map Nest 12.7.6 `HttpException` body-parser 413/415/400 statuses to `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, and `BAD_REQUEST`. |
| `drizzle-orm` (with `drizzle-kit@0.31.11`) | `0.45.4` | Cleared high SQL identifier escaping advisory. Production error handling already unwraps `.cause` via `getDatabaseErrorCode`. Updated `scripts/processing-commit.test.ts` and `scripts/recipe-conversion.integration.test.ts` to check `getDatabaseErrorCode(error) === '22003'` for Drizzle 0.45 `DrizzleQueryError`. |

- **Clean install & audit:** Isolated `npm ci` (Windows working checkout held `@msgpackr-extract` `.node` lock) and `npm audit --audit-level=high` exited `0` with **0 critical, 0 high, and 15 moderate** vulnerabilities (`cron-parser`/`semver` via `bullmq`, `esbuild` via `drizzle-kit`, and `minimatch` via `eslint`/`typescript-eslint`).
- **Build, typecheck, migrations & diff gates:** `npm run typecheck:test`, `npm run build`, `npm run db:validate` (4 migrations), `npm run verify:diff -- a0c7187`, and strict Orin (`orin v0.2.0 --strict --no-color --base a0c7187`: `No loosened guardrails`) all passed.
- **Disposable PostgreSQL suite (`npm run test:postgres`):** Ran 670 tests: 661 passed in the full run; 2 Drizzle `DrizzleQueryError` rollback assertions were fixed in `8c77628` and passed 9/9 on `test:postgres`; `scripts/nest-catalog.integration.test.ts` hit the known Windows full-suite 30s timeout and passed 1/1 standalone in 9.9s; 1 pre-existing baseline failure (`scripts/billing-worker-settlement.integration.test.ts`, previously reproduced on `feaa380` with Zod 3) recurred unchanged.
- **Skipped tests (5):** Docker Desktop was not running and no local loopback Redis was available (`NEUTON_TEST_REDIS_URL` unset), so the 4 Redis-backed tests skipped (`scripts/bullmq-order-retire.integration.test.ts` / BullMQ worker drain, BullMQ receipt reservation retry, and both sign-in rate-limit Redis tests) alongside 1 optional `RECIPE_PHOTO_IPHONE_HEIC` fixture test. The Redis-backed cases remain to be exercised once loopback Redis or CI `quality-test` runs.
