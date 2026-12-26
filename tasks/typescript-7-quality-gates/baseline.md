# Quality-gate cleanup baseline

This baseline captures the remaining findings to clean up in both repositories after all seven Scrapy-parity CI jobs, staged hooks, and strict compiler checks were configured on `feat/FB/n316-typescript-7-quality-gates`.

- **Neuton-Back head:** `3b47906c574792568ebbd2e714d7584d91e2f109`
- **Neuton-Front head:** `b84ccb32494cec299a352a0ee10c02ad6c91b64b`

## Summary by gate

| Check | Neuton-Back | Neuton-Front |
| --- | --- | --- |
| Strict TypeScript (`npm run typecheck:strict`) | 114 errors | 177 errors |
| ESLint (`npm run lint:eslint`) | 2,963 errors, 22 warnings across 344 scanned files | 1,443 errors, 32 warnings across 392 scanned files |
| Biome (`npm run lint:biome`) | 1,004 errors, 14 warnings, 15 informational | 924 errors, 65 warnings, 7 informational |
| Knip (`npm run deadcode`) | 2 files, 45 exports, 18 types | 1 file, 41 exports, 25 types |
| Opengrep SAST (`quality-sast`) | 0 findings, 0 scanner errors (344 scanned files) | 1 finding, 0 scanner errors (322 scanned files) |
| Dependency audit (`npm audit --audit-level=high`) | 1 critical, 5 high, 15 moderate, 0 low | 4 critical, 4 high, 11 moderate, 1 low |
| Orin diff integrity (`quality-diff-integrity`) | 0 weakened guardrails; 1 install-script review note (`lefthook@2.3.3`) | 0 weakened guardrails; 1 install-script review note (`lefthook@2.3.3`) |
| Workflow lint (`actionlint`) | 0 errors | 0 errors |
| Advisory type diff (`npm run verify:diff -- origin/main`) | 0 findings | 0 findings |
| Current app typecheck & build | Passing (`typecheck`, `typecheck:test`, `build`) | Passing (`typecheck`, `build`, `check:tokens`) |
| Test suite (local Windows run) | `test:postgres` + Redis: 665 tests (661 passed, 2 failed, 1 timed out, 1 env-fixture skip) | Vitest: 90 files / 886 tests passed (0 failed) |

## Strict TypeScript diagnostics

Current app builds and `npm run typecheck` pass on TypeScript `7.0.2`. The diagnostics below come from `npm run typecheck:strict`, which adds Scrapy's stricter compiler flags (`erasableSyntaxOnly`, `noImplicitReturns`, and on Front `noUncheckedIndexedAccess` and `noImplicitOverride`).

| Code | Neuton-Back | Neuton-Front | Example message |
| --- | ---: | ---: | --- |
| `TS1294` | 106 | 8 | This syntax is not allowed when 'erasableSyntaxOnly' is enabled. |
| `TS18048` | 0 | 88 | 'last' is possibly 'undefined'. |
| `TS2532` | 0 | 44 | Object is possibly 'undefined'. |
| `TS2322` | 0 | 12 | Type 'DocumentSource \| undefined' is not assignable to type 'DocumentSource'. |
| `TS2345` | 0 | 11 | Argument of type 'DocumentSource \| undefined' is not assignable to parameter of type 'DocumentSource'. |
| `TS7030` | 8 | 1 | Not all code paths return a value. |
| `TS2488` | 0 | 5 | Type 'any[] \| undefined' must have a '[Symbol.iterator]()' method that returns an iterator. |
| `TS4114` | 0 | 3 | This member must have an 'override' modifier because it overrides a member in the base class 'Component<BoundaryProps, BoundaryState, any>'. |
| `TS7006` | 0 | 2 | Parameter 'p' implicitly has an 'any' type. |
| `TS2464` | 0 | 1 | A computed property name must be of type 'string', 'number', 'symbol', or 'any'. |
| `TS2538` | 0 | 1 | Type 'undefined' cannot be used as an index type. |
| `TS4115` | 0 | 1 | This parameter property must have an 'override' modifier because it overrides a member in base class 'Error'. |

## High and critical dependency audit entries

`npm audit --audit-level=high` fails on high and critical advisories. npm lists both advisory packages and direct/transitive dependents.

| Repository | Package | Severity | Dependency |
| --- | --- | --- | --- |
| Neuton-Back | `cross-spawn` | critical | Transitive |
| Neuton-Back | `@nestjs/platform-express` | high | Direct |
| Neuton-Back | `drizzle-orm` | high | Direct |
| Neuton-Back | `multer` | high | Transitive |
| Neuton-Back | `ws` | high | Transitive |
| Neuton-Back | `zod` | high | Direct |
| Neuton-Front | `cross-spawn` | critical | Transitive |
| Neuton-Front | `tinypool` | critical | Transitive |
| Neuton-Front | `vite` | critical | Direct |
| Neuton-Front | `vitest` | critical | Direct |
| Neuton-Front | `jsdom` | high | Direct |
| Neuton-Front | `parse5` | high | Transitive |
| Neuton-Front | `react-router` | high | Transitive |
| Neuton-Front | `ws` | high | Transitive |

## SAST and diff-integrity review items

- **Neuton-Back Opengrep:** 0 findings, 0 errors across 344 scanned files (`--enable-interfile --interfile-depth=8`).
- **Neuton-Front Opengrep:** 1 finding, 0 errors across 322 scanned files (`--enable-interfile --interfile-depth=16` and verified identical at depth 32):
  - `opengrep.neuton-front-tainted-outbound-http` at `functions/api-proxy.ts:63` (`upstream = await fetchImpl(destination, init);`) where `context.request.url` flows through `incoming.pathname` and `incoming.search` into `new URL(..., target.origin)`. During Task 15, verify the resolved origin against `target.origin` (or add the explicit origin-check/sanitizer pattern) so the SSRF guardrail is both enforced at runtime and recognized by the scanner.
- **Orin (`quality-diff-integrity`):** 0 weakened guardrails in either repo. Both branches report a single expected foundation-PR review item (`install-script`: `lefthook@2.3.3` in `package-lock.json`), which belongs in the foundation tooling PR review rather than code cleanup.

## Local test notes

- **Neuton-Front:** All 90 test files (886 tests) passed locally, and `npm run check:tokens` passed.
- **Neuton-Back (`test:postgres` + loopback Redis on Windows):** 661 of 665 tests passed.
  - 1 expected skip: `decodes an iPhone 15 Pro HEIC with a container rotation` (requires `RECIPE_PHOTO_IPHONE_HEIC` fixture path).
  - 1 deterministic assertion failure to investigate: `scripts/billing-worker-settlement.integration.test.ts:76` (`grouped receipt and recipe jobs settle once across redelivery and downgrade` returned `{ status: 'unverified', processed: true, committed: true, held: false }` instead of `{ status: 'pending', processed: false, committed: false, held: true }`; also reproduced in the focused service run).
  - 2 local Windows PostgreSQL concurrency/disk-I/O failures during the full 665-test run to verify on Linux GitHub-hosted CI: `scripts/migrate.integration.test.ts` (`PostgresError: could not extend file "..._fsm": Bad file descriptor`) and `scripts/nest-catalog.integration.test.ts` (30s timeout under load; passed in focused runs).

## Knip unused files and exports

No unused runtime or dev dependencies remain in either repo after retiring Prettier in Front.

| Repository | Type | Path or count |
| --- | --- | --- |
| Neuton-Back | Unused file | `src/lib/supermarket/index.ts` |
| Neuton-Back | Unused file | `scripts/support/inventoryFixture.ts` |
| Neuton-Back | Unused exports / types | 45 exports, 18 exported types |
| Neuton-Front | Unused file | `src/pages/NewOrderPage/components/Row/Row.tsx` |
| Neuton-Front | Unused exports / types | 41 exports, 25 exported types |

## ESLint findings by rule

Note on `no-restricted-syntax`:
- **Neuton-Back (17 errors):** 12 explicit type predicates (`value is T`) + 5 forbidden comments in production source/scripts.
- **Neuton-Front (27 errors):** 25 explicit type predicates (`value is T`) + 2 forbidden comments in production source/scripts.

| Rule or diagnostic category | Neuton-Back | Neuton-Front |
| --- | ---: | ---: |
| `@typescript-eslint/no-unsafe-member-access` | 864 errors | 45 errors |
| `@typescript-eslint/consistent-type-assertions` | 413 errors | 185 errors |
| `@typescript-eslint/no-confusing-void-expression` | 37 errors | 423 errors |
| `@typescript-eslint/no-non-null-assertion` | 295 errors | 122 errors |
| `@typescript-eslint/no-unnecessary-condition` | 217 errors | 147 errors |
| `@typescript-eslint/require-await` | 271 errors | 77 errors |
| `@typescript-eslint/no-unsafe-assignment` | 223 errors | 21 errors |
| `@typescript-eslint/no-unsafe-argument` | 120 errors | 24 errors |
| `@typescript-eslint/no-floating-promises` | 10 errors | 133 errors |
| `@typescript-eslint/no-empty-function` | 77 errors | 38 errors |
| `@typescript-eslint/no-unsafe-call` | 95 errors | 4 errors |
| `@typescript-eslint/no-unnecessary-type-assertion` | 51 errors | 45 errors |
| `@typescript-eslint/restrict-template-expressions` | 44 errors | 17 errors |
| `sonarjs/cognitive-complexity` | 22 warnings | 31 warnings |
| `no-restricted-syntax` | 17 errors | 27 errors |
| `@typescript-eslint/no-deprecated` | 36 errors | 4 errors |
| `@typescript-eslint/no-unsafe-return` | 30 errors | 9 errors |
| `@typescript-eslint/unbound-method` | 16 errors | 21 errors |
| `@typescript-eslint/consistent-type-imports` | 10 errors | 21 errors |
| `@typescript-eslint/no-extraneous-class` | 24 errors | 1 error |
| `security/detect-unsafe-regex` | 20 errors | 5 errors |
| `import-x/no-duplicates` | 15 errors | 8 errors |
| `@typescript-eslint/no-explicit-any` | 22 errors | 0 |
| `@typescript-eslint/no-misused-promises` | 1 error | 14 errors |
| `@typescript-eslint/no-unused-vars` | 13 errors | 0 |
| `@typescript-eslint/no-base-to-string` | 8 errors | 4 errors |
| `@typescript-eslint/prefer-promise-reject-errors` | 6 errors | 4 errors |
| `@typescript-eslint/no-invalid-void-type` | 0 | 9 errors |
| `@typescript-eslint/no-dynamic-delete` | 3 errors | 5 errors |
| `@typescript-eslint/no-unnecessary-boolean-literal-compare` | 1 error | 7 errors |
| `@typescript-eslint/restrict-plus-operands` | 7 errors | 0 |
| `@typescript-eslint/no-unnecessary-type-conversion` | 1 error | 5 errors |
| `@typescript-eslint/unified-signatures` | 6 errors | 0 |
| `@typescript-eslint/no-unsafe-enum-comparison` | 0 | 5 errors |
| `@typescript-eslint/use-unknown-in-catch-callback-variable` | 3 errors | 2 errors |
| `prefer-const` | 3 errors | 0 |
| `@typescript-eslint/no-meaningless-void-operator` | 0 | 2 errors |
| `@typescript-eslint/no-unused-destructure-type-properties` | 0 | 2 errors |
| `@typescript-eslint/switch-exhaustiveness-check` | 0 | 2 errors |
| `import-x/no-cycle` | 0 | 2 errors |
| `@typescript-eslint/await-thenable` | 1 error | 0 |
| `@typescript-eslint/no-unnecessary-type-parameters` | 0 | 1 error |
| `@typescript-eslint/no-unsafe-enum-assignment` | 0 | 1 error |
| `@typescript-eslint/no-unsafe-function-type` | 1 error | 0 |
| `@typescript-eslint/only-throw-error` | 0 | 1 error |
| `no-control-regex` | 1 error | 0 |
| `no-unexpected-multiline` | 1 error | 0 |
| `react-hooks/exhaustive-deps` | 0 | 1 warning |

## Biome findings by rule and formatting category

Many `format` and `assist/source/organizeImports` diagnostics are auto-fixable via Biome once code slices are cleaned up.

| Rule or diagnostic category | Neuton-Back | Neuton-Front |
| --- | ---: | ---: |
| `format` | 336 errors | 410 errors |
| `assist/source/organizeImports` | 222 errors | 234 errors |
| `lint/style/noNonNullAssertion` | 295 errors | 122 errors |
| `lint/suspicious/noEmptyBlockStatements` | 77 errors | 38 errors |
| `lint/a11y/noSvgWithoutTitle` | 0 | 43 errors |
| `lint/suspicious/noConsole` | 30 errors | 1 error |
| `lint/complexity/noImportantStyles` | 0 | 25 warnings |
| `lint/style/useImportType` | 10 errors | 12 errors |
| `lint/suspicious/noExplicitAny` | 22 errors | 0 |
| `lint/style/useTemplate` | 15 informational | 6 informational |
| `lint/a11y/useButtonType` | 0 | 19 errors |
| `lint/style/noDescendingSpecificity` | 0 | 16 warnings |
| `lint/style/useComponentExportOnlyModules` | 0 | 13 warnings |
| `lint/complexity/useOptionalChain` | 7 warnings | 5 warnings |
| `lint/suspicious/useIterableCallbackReturn` | 3 errors | 7 errors |
| `lint/a11y/useSemanticElements` | 0 | 8 errors |
| `lint/suspicious/noImplicitAnyLet` | 4 errors | 1 error |
| `lint/a11y/noNoninteractiveElementToInteractiveRole` | 0 | 4 errors |
| `lint/a11y/useAriaPropsSupportedByRole` | 0 | 4 errors |
| `lint/correctness/noUnsafeOptionalChaining` | 0 | 4 errors |
| `lint/a11y/useValidAnchor` | 0 | 3 errors |
| `lint/correctness/noUnusedImports` | 3 warnings | 0 |
| `lint/suspicious/noAssignInExpressions` | 1 error | 2 errors |
| `lint/suspicious/noConfusingVoidType` | 0 | 3 warnings |
| `lint/suspicious/noPrototypeBuiltins` | 0 | 3 warnings |
| `lint/a11y/noNoninteractiveTabindex` | 0 | 2 errors |
| `lint/a11y/noRedundantRoles` | 0 | 2 errors |
| `lint/a11y/noStaticElementInteractions` | 0 | 2 errors |
| `lint/a11y/useFocusableInteractive` | 0 | 2 errors |
| `lint/a11y/useKeyWithClickEvents` | 0 | 2 errors |
| `lint/suspicious/noControlCharactersInRegex` | 2 errors | 0 |
| `lint/a11y/noAutofocus` | 0 | 1 error |
| `lint/complexity/noBannedTypes` | 1 warning | 0 |
| `lint/complexity/noStaticOnlyClass` | 1 warning | 0 |
| `lint/complexity/noUselessFragments` | 0 | 1 informational |
| `lint/correctness/noUnusedFunctionParameters` | 1 warning | 0 |
| `lint/correctness/noUnusedVariables` | 1 warning | 0 |
| `lint/style/useConst` | 1 error | 0 |
| `lint/suspicious/noShadowRestrictedNames` | 0 | 1 error |
| `lint/suspicious/noThenProperty` | 1 error | 0 |
