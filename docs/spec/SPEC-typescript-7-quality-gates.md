# Spec for TypeScript 7 and Scrapy quality gates

## Decisions and assumptions

- Apply the final merged JavaScript standards from Scrapy-API and Scrapy-Dev to Neuton-Back and Neuton-Front respectively. Carry over commands, rule severities, tool pins, and CI check behavior wherever applicable. Record every framework-specific conversion with verification.
- Use TypeScript 7.0.2 to typecheck and build both apps and Scrapy's TypeScript 6 setup for typed ESLint. Use Node 24 for the new CI workflow. Verify the existing build and deployment entry points against the resulting artifacts.
- Refactor Neuton code when strict rules require it, including constructor parameter properties. Preserve app behavior, contracts, and deployment architecture. Treat a proven compiler or framework incompatibility as a decision with evidence.
- Target all seven green checks in both repos with clean local verification. Start the new GitHub checks as informational. The recommended final state makes them required before merging to `main`.
- Track the cross-repo work in one Neuton-Back issue on the Neuton-AI project. Keep the detailed work list in this repository under a dedicated task directory.

## Objective

Give Neuton's contributors and maintainers the same local and CI feedback used by Scrapy after TypeScript hardening. A contributor can install the locked toolchain, run the same checks as GitHub, and tell which compiler, rule, dependency, or test caused a failure. Neuton builds and runs under TypeScript 7 with its existing Nest and React application behavior.

## Reference baseline

Scrapy-API PR #43 at `031b9478ae0c649065105fadaf5b653935c6d98d` and Scrapy-Dev PR #16 at `61ff45773546c476c0679b12f8dd679585e8b8dd` are the source of truth. Issue #31 captures the initial rollout. The later ESLint implementation enforces the comment policy and resolves the early frontend tooling block. [Scrapy-API #31](https://github.com/ScrapyInc/Scrapy-API/issues/31) · [Scrapy-API #42 and PR #43](https://github.com/ScrapyInc/Scrapy-API/pull/43) · [Scrapy-Dev #15 and PR #16](https://github.com/ScrapyInc/Scrapy-Dev/pull/16)

The [capability map](CAPABILITY-MAP-typescript-7-quality-gates.md) links the requirements for each module. The [decision record](typescript-7-quality-gates/decisions.md) records the evidence, conversions, and remaining verification. The [plan](../../tasks/typescript-7-quality-gates/plan.md) and [checklist](../../tasks/typescript-7-quality-gates/todo.md) define delivery.

## Tech stack

Neuton-Back uses Nest/Express, Drizzle/PostgreSQL, BullMQ/Redis, Zod, and the Node test runner via tsx. Neuton-Front uses React, Vite, Tailwind 3/PostCSS, Pages Functions, and Vitest with Testing Library, jsdom, and MSW. Both keep npm and separate committed lockfiles. Compiler, lint, scanner, and CI pins are in the module specs.

## Commands

Run these from the relevant Git root after the tooling is added.

| Purpose                            | Command                                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Reproduce the package tree         | `npm ci`                                                                                                              |
| Confirm application compiler       | `npm run compiler:version`                                                                                            |
| Run combined quality checks        | `npm run check:all`                                                                                                   |
| Check style and lint               | `npx --no-install biome check .` and `npm run lint:eslint`                                                            |
| Check types and project assignment | `npm run typecheck`, plus `npm run typecheck:test` in Back                                                            |
| Check entry points and dead code   | `npm run deadcode`                                                                                                    |
| Review changed type expressions    | `npm run verify:diff -- origin/main`                                                                                  |
| Run existing app checks            | `npm test` and `npm run build` in both. Also `npm run check:tokens` in Front.                                         |
| Run Back integration tests         | `npm run test:postgres` with disposable PostgreSQL tools and optional isolated loopback Redis                         |
| Check dependencies                 | `npm audit --audit-level=high`                                                                                        |
| Install and test staged checks     | `npx --no-install lefthook validate`, `npx --no-install lefthook install`, `npx --no-install lefthook run pre-commit` |

## Project structure

Add repo-root `biome.jsonc`, `eslint.config.mjs`, `knip.json`, and `lefthook.yml` per Git root. Configure each repo's actual `tsconfig*.json` file set. Put the PR workflow in `.github/workflows/quality-gates.yml`, SAST rules in `.opengrep/rules.yml`, and the review script in `scripts/verify-type-hardening-diff.*`. Back source lives in `src/` and tests in `scripts/`. Front source lives in `src/` and `functions/`, with colocated tests. Keep the design-token and Postgres harness scripts in their existing locations.

## Code style

Follow the corresponding Scrapy formatter with two-space indentation. Use named types or inferred types, `import type` for type-only imports, guards or schemas for boundary values, and explicit paths for promise errors. A Nest conversion keeps the injection token and parameter index while moving the field declaration out of the constructor.

```ts
@Injectable()
export class UploadsService {
  private readonly persistence: UploadsPersistence;

  constructor(@Inject(UploadsPersistence) persistence: UploadsPersistence) {
    this.persistence = persistence;
  }
}
```

## Testing strategy

Reuse both app suites and add targeted cases where a new rule or runtime decoder needs a regression test. Back verifies the emitted Nest app, existing Node contract and integration tests, and disposable PostgreSQL/Redis behavior. Front verifies existing Vitest tests, Pages proxy behavior, design tokens, and Vite output. Use disposable Git fixtures to prove the checks detect violations. Record test outcomes, skips, build artifacts, and per-tool counts for both repositories. Existing user-facing behavior and test coverage are the baseline.

## Boundaries

- **Always** preserve existing API, worker, UI, and deployment contracts. Fix legitimate diagnostics in code or dependencies and keep the settings reviewable. Honor the project's standing Definition of Done.
- **Ask first during implementation** if a demonstrated framework incompatibility requires weakening a Scrapy gate, changing product behavior or persistent schemas, or changing the production runtime outside verified compatibility needs. Record the reproducer and impact while independent work continues.
- **Never** use unsupported peer installs, suppressions, `--no-verify`, skipped tests to hide regressions, or broad exclusions to make checks pass. Keep user-specific Antigravity configuration local.
- **Outside this initiative** are Python checks, the separate Scrapy Gitleaks and Dependabot tickets, product redesign, and adoption of Scrapy's application frameworks.

## Success criteria

- [ ] Both repos typecheck and build using the pinned TS 7 compiler. ESLint independently uses the pinned TS 6 compiler and covers all assigned first-party TS projects.
- [ ] Both repos pass `npm run check:all`, `npm test`, `npm run build`, and their repo-specific checks. Staged checks behave consistently on Windows and CI verification passes on Linux.
- [ ] Both repos publish the seven Scrapy status names and pass the behavioral verification in the module specs. Backend emits and boots correctly and frontend output preserves alias, CSS, and worker behavior.
- [ ] Passing and deliberately failing fixtures show each guardrail is active, dependency audits report zero high or critical findings, and service-backed coverage is exercised with a documented skip policy.
- [ ] Following the informational rollout, verified GitHub branch rules require the seven checks for `main` in both repos and the existing push-side verification coverage is preserved.

## Open questions

Planning choices have been resolved as documented in the [decision record](typescript-7-quality-gates/decisions.md). Compiler and deployment parity, lockfile remediation, and CI configuration are implementation proof points. Escalate only if a proof point fails and preserving both the rule and current behavior requires a scope decision.
