# Spec for compiler and static checks

Module `compiler-and-static-checks` gives both repos the locked compilers and the same static checks as the corresponding Scrapy repo. It provides `quality-js` and the commands used by remediation and enforcement.

## Toolchain

| Item | Back | Front |
| --- | --- | --- |
| Application compiler | `typescript-7: "npm:typescript@7.0.2"` | Same |
| TypeScript API for ESLint | `typescript: "6.0.3"` | `typescript: "npm:@typescript/typescript6@6.0.2"` |
| ESLint | `eslint@10.14.0`, `typescript-eslint@8.72.1` | `eslint@10.17.0`, `typescript-eslint@8.77.0` |
| Shared dev pins | `@eslint/js@10.0.1`, `@biomejs/biome@2.6.12`, `knip@6.57.0`, `eslint-plugin-import-x@4.20.4`, `eslint-plugin-sonarjs@4.2.3`, `eslint-plugin-security@4.2.1`, `@eslint-community/eslint-plugin-eslint-comments@4.8.1`, `lefthook@2.3.3` | Same. Front also keeps React hooks and refresh checks. Upgrade `eslint-plugin-react-hooks` from 5.2 to an ESLint 10-compatible release, with 7.1.1 as the verified peer-range candidate. Refresh 0.4.26 declares `eslint >=8.40`; verify its rules execute under ESLint 10 before deciding whether to upgrade. |
| Supporting dependencies | Keep tsx, Nest and existing runtime dependencies unless needed for compatibility or audit remediation. Reuse Zod while migrating its existing contracts to 4.6.7. | Add `zod@4.6.7`. Add direct `@types/node` for a Node config if it is used alongside the existing Vite types. Use `eslint-import-resolver-typescript@4.4.6` if needed to resolve `@/*` for import-rule fixtures. |

The `compiler:version` script runs `node ./node_modules/typescript-7/bin/tsc --version`. Verify scripts resolve `7.0.2` and that `node -p "require('typescript').version"` returns the chosen 6.x API. A clean npm install resolves peers without `--force` or `--legacy-peer-deps`. Keep one lockfile per repo. Use Node 24 for quality CI and verify the existing deployment and development commands independently.

## Compiler conversion

- **Back.** Wire `typecheck`, `typecheck:test`, and `build` to the TS 7 binary. Use `-p tsconfig.json --noEmit`, `-p tsconfig.test.json --noEmit`, and `-p tsconfig.build.json` respectively. Keep the existing Nest decorator configuration and NodeNext production emit with the current `dist/` entry points. Apply `noImplicitReturns`, `erasableSyntaxOnly`, and `verbatimModuleSyntax` with existing strict flags. Convert constructor parameter properties to fields with explicit assignment. Keep the decorators, injection tokens, parameter order, import values used by decorators, initialization semantics, and target/module behavior. Continue running tsx-based development and test paths.
- **Front.** Remove `baseUrl`, which TS 7 rejects. Keep `@/*` as a config-relative `paths` mapping and the corresponding Vite/Vitest resolver. Confirm resolution for extensionless, aliased, relative, and worker imports. Add app, Node tooling, and auxiliary project coverage so `tsc -b --noEmit` checks browser code, Pages Functions, colocated tests and setup, and Vite/Vitest configs. Build with the TS 7 project command followed by Vite. Apply `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`. Retain the existing unused-symbol checks.
- **Typed lint.** Keep the ESLint parser on the TS 6 API. Use `strictTypeChecked` and `projectService: true` where it discovers the right TS project. Assign auxiliary paths through a dedicated lint project where needed, following Scrapy-Dev. Back includes root tools and CLI scripts as well as tests and source. Front includes TSX and Node configs. JavaScript tooling uses the corresponding non-type-aware rules and runtime globals. Verify TS 6 can read shared configs and resolves imports and JSX. Use a narrowly compatible lint config if the TS 7 flags or project graph differ.

## Rules and entry points

- **Biome.** Port the respective Scrapy Biome config. Use two-space formatting. Treat explicit any, disallowed console calls, debugger statements, empty blocks, non-null assertions, missing const, and missing type imports as errors. Allow console warnings and errors. Port Front's hook and component-export checks, HTML settings, and CSS coverage with actual Tailwind 3 fixtures. Keep generated-file exclusions specific to Neuton. Check PWA assets and compiled CSS before retiring Prettier.
- **ESLint.** Port the merged flat rules and presets. Disable inline config and reject all TypeScript suppression directives. Preserve unused-disable and ESLint comments diagnostics, typed import and assertion constraints, explicit-predicate bans, promise rules with `ignoreVoid: false`, exhaustive switches, strict template interpolation, cycle and duplicate import rules, unsafe regex and expression-eval checks, empty-function rules, and cognitive complexity warnings above 15. Run with zero allowed warnings. Permit Front's existing React and view/domain architectural constraints. For Back, keep Scrapy's exception for known `node:test` registration calls while maintaining rejection handling in test bodies and subtests.
- **Comment policy.** Use the merged ESLint AST restriction on comments in source and production scripts. Treat Back's Node tests and test-only support and Front's colocated tests, setup, and fixtures as the equivalent of Scrapy's test directory. Keep prose there and continue blocking suppression directives. Cover Front's first-party non-test Pages Functions. Classify mixed-use helpers by production reachability and check them as production code. Keep root config comments available for configuration maintenance.
- **Knip.** Start with Scrapy's real-entry approach. Back includes server, worker, migration, Drizzle config, retained CLI entry points, and Node suites. Front includes app, bracket-named Pages route, Vite/Vitest, PWA and worker entries as applicable, and the design-token script. Account for dynamic entries with fixtures. Delete genuinely unused code after checking framework discovery and callers.

`lint:eslint` runs `eslint --max-warnings 0`. `deadcode` runs `knip`. `check:all` runs Biome, ESLint, both applicable typechecks, and Knip. Preserve the existing `verify` breadth and Front's `lint:fix` behavior, and expose Front's `format` as `biome format --write .`.

## Verification and acceptance

- [ ] `npm ci` works on Windows and Linux and compiler identity checks distinguish application and ESLint compilers. App and tooling config entry points are included and lint imports resolve under both compiler projects.
- [ ] `npm run typecheck`, Back's `npm run typecheck:test`, scoped Nest runtime tests, Front Vite/Vitest, and both builds pass. Compare emitted imports, decorator injection, app and worker entry points, and frontend CSS and aliases to the current builds.
- [ ] Passing and failing fixtures verify comment scope, suppressions, casts, predicates, non-null assertions, unhandled promises, import cycles, complexity, generated exclusions, and actual unused exports. `npm run check:all` runs the specified checks and ends clean per repo.
