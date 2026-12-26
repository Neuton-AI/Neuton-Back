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
| Existing suite | `npm run verify` passed on base. After the compiler upgrade, `npm test` passed 541 tests and skipped 124 service-bound cases. Nine focused catalog tests passed after the first Nest conversion. | `npm run verify` on base and `npm test -- --maxWorkers=3` after the compiler switch each passed 884 tests and failed two. `RecipeEditPage.test.tsx` failed in both runs. The other failure was `SwitchShopSheet.test.tsx` on base and `Sheet.test.tsx` after the switch. |
| Focused integration | The disposable PostgreSQL harness passed the Nest catalog test. Five tests passed with zero skips across catalog, billing retry and both sign-in limit suites when run with the pinned Redis container on a loopback port. | All 122 sync and Pages proxy tests passed after the ESLint update. The existing lint command passed with one pre-existing React Hooks warning, and the design-token check passed. |

The category conversion retains the injection tokens, optional dependency, default database and parameter order. An emitted-app smoke test verified the injected instances and the unauthenticated categories route. The remaining constructor conversions and Scrapy compiler flags are tracked in the checklist.

The Front compiler required a config-relative alias and an explicit annotation using the existing `DocumentData` type. The ESLint upgrade also required attaching the original error as `cause` in three sync error wrappers. Their existing messages and error classes remain the same.

## Local quality baselines

| Command | Neuton-Back | Neuton-Front |
| --- | --- | --- |
| `npm run lint:biome` | 1,305 errors and 275 warnings | 925 errors and 65 warnings |
| `npm run lint:eslint` | Initial scan found 2,963 errors and 22 warnings across 343 files, with zero parser errors. | Initial scan found 1,446 errors and 32 warnings across 391 files, with zero parser errors. This count preceded the three sync cause fixes. |
| `npm run deadcode` | 2 unused files, 45 unused exports and 18 unused exported types | 1 unused file, 1 unused dev dependency, 41 unused exports and 25 unused exported types |
| `npm audit --audit-level=high` | 5 high and 1 critical | 4 high and 4 critical |
| `npm run check:all` | Stops at the Biome findings with exit code 1. | Stops at the Biome findings with exit code 1. |

The scans use Biome `2.6.12` and Knip `6.57.0` in both repos. Back uses ESLint `10.14.0` with typescript-eslint `8.72.1`. Front uses ESLint `10.17.0` with typescript-eslint `8.77.0`, React Hooks `7.1.1` and TypeScript import resolver `4.4.6`. Both use the Scrapy pins for the ESLint comments, import, security and SonarJS plugins.

Biome recognized the Tailwind directives in the Front stylesheet and preserved them during formatting. The three legacy `@tailwind` declarations in `src/index.css` have a file-specific allowance. Biome skips the vendored `public/flags` pack. Front keeps its existing ESLint and Prettier entry points during this rollout.

The typed ESLint fixtures distinguish production prose from test prose and catch explicit predicates, casts and TypeScript suppression directives. Front detected an import cycle across the `@/` alias using its TypeScript project references. Knip debug output confirmed the API, worker, migration, browser and Pages entry points. The unused-export fixture reported the unused symbol and followed the imported one. Back's Knip config accounts for the Poppler system binary and the HEIC module resolved through `createRequire`.

`npm run verify:diff -- origin/main` ran on both branches. Isolated Git fixtures confirmed that changed lines, renamed paths with spaces and untracked files produce findings. Deleted files and pre-existing findings on untouched lines did not appear. Reports retained exit code 0.

## GitHub reporting

The committed workflows define `quality-js`, `quality-dependency-audit`, `quality-test`, `quality-build` and `quality-workflow-lint`. Actionlint `1.7.12` accepted both workflows and rejected an invalid-step fixture. The existing CI workflows still run on pushes and PRs. Clean installs, typechecks and production builds passed locally at the workflow commits `3352df0` in Back and `5eefb0c` in Front. Front's design-token check also passed. GitHub-hosted runs and required status verification are pending.

Lefthook, Opengrep, Orin, the remaining strict compiler and lint remediation, dependency audit remediation and enforced checks are open in the [implementation checklist](todo.md).
