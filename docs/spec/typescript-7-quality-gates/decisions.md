# Decision record for the Scrapy quality-gate port

The owner delegated the interview decisions and asked for a spec, plan, task checklist, and one matching project issue. The table records the choices made for this plan.

| Question or hidden assumption | Decision and basis |
| --- | --- |
| What does a carbon copy mean? | Start with the final merged Scrapy-API and Scrapy-Dev configs and exact pins. Compare checks, rule options, and job behavior explicitly. Adapt repo paths, framework ingestion, supported syntax, and runtime contracts with evidence. |
| Which Scrapy version takes precedence? | The merged #43/#16 heads take precedence over the earlier #31 rollout. They have working strict ESLint and an ESLint-integrated comment policy. Keep seven CI statuses. |
| Is TS 7 optional? | Use `7.0.2` for all application typecheck and build commands. Install the corresponding TS 6 compiler under the conventional `typescript` name for the type-aware ESLint stack. Verify runtime compiler identity through the actual commands. |
| Who changes their code when a rule fails? | Refactor Neuton where the change preserves behavior, even across many files. Keep rule strength. Escalate a reproducible incompatibility that requires a change to framework or product behavior. |
| Can Back enable erasable syntax? | Convert constructor parameter properties to explicit fields and assignments. Preserve Nest's `@Inject` decorators, tokens, indices, initialization order, JS import values, and emitted artifacts. TS 7 emitted and ran a synthetic decorated constructor with explicit fields under both strict flags. Prove the real Nest bootstrap and routes before landing. |
| Can Front use its current alias config? | Remove TS 7's rejected `baseUrl`; use config-relative `paths` and verify the existing Vite/Vitest aliases and worker resolution. Split compiler coverage by browser, Node tooling, and auxiliary functions/tests as needed. |
| Exactly which existing rules and tooling stay? | Keep Neuton's React Hooks/Refresh rules, view/domain import boundaries, design tokens, Tailwind 3/PostCSS, PWA, build entries, and test runners. Check TS path aliases in lint resolution. Replace Front's Prettier after checking formatter coverage. |
| Can Front reuse present ESLint plugins? | ESLint 10 from Scrapy requires an upgrade from Hooks 5.2.0. npm metadata confirms Hooks 7.1.1 supports ESLint 10. Start Refresh on its current compatible peer range and test runtime rule execution. Preserve the current hook rule behavior when mapping presets. |
| How does zero-comments apply to colocated tests? | Ban production prose in source, production scripts and Pages Functions. Apply Scrapy's test exception to real test files and strictly test-only helpers, including Back's `scripts/` tests and Front's colocated tests. Keep suppression bans everywhere. |
| Is a new record type a lint violation? | Report new `Record<string, unknown>` uses in the AST diff script for review. The local script stays advisory. Explicit handwritten predicates block through ESLint. Preserve assertion helpers and genuine inferred narrowing. |
| What does runtime validation cover? | Decode untrusted data where it crosses into typed application code. Front adds Zod 4.6.7. Back upgrades existing Zod to 4.6.7 and reuses its schemas. Preserve status/error semantics, cookies, streams, retry and transaction ordering, and previously supported persisted data. |
| Do we rewrite dependencies across the stack? | Keep existing app frameworks and use the smallest tested updates that satisfy compatibility and the audit. Separate semver-major changes into dependency families. Segregate intentional tooling changes for Orin review. |
| What runtime and unit tests apply? | Use Node 24 in the new quality workflow as in Scrapy. Preserve the existing production entry points and runtime support until compatibility is verified. Back runs its disposable Postgres harness and an isolated loopback Redis service for affected tests. Front runs its current Vitest suite and design-token check. |
| Should tests be moved into Scrapy's paths? | Keep Neuton's existing folder layouts. Assign each folder a compiler/lint project and a documented Knip entry as appropriate. |
| Which security rules apply? | Port the committed full-tree, cross-file Opengrep checks. Map Back's SQL/process/HTTP families and Front's process/HTTP families to real Neuton inputs and destinations. Use a frontend SQL rule only when a first-party SQL destination exists. Keep npm audit and pinned Orin separate. |
| When should quality checks block merges? | Informational statuses first so baseline defects can be fixed without a permanent bypass. After a verified clean rollout, require the seven status names on `main` for both repos. Confirm required checks and any active merge queue semantics. |
| What if existing CI overlaps? | Keep existing push and PR verification working during rollout. Reconcile overlapping commands only after independent statuses and current push coverage are verified. Keep Neuton-only checks wired. |
| Do we install a new agent guard? | Reuse Neuton's byte-identical workspace Antigravity hook. Verify with synthetic paths during rollout. Keep that Windows configuration out of the repositories. |
| Do Python, Gitleaks, or Dependabot get added? | Python is excluded by request. Gitleaks and Dependabot follow separate Scrapy issues and are excluded from this port. |
| Where does cross-repo tracking live? | Use one Neuton-Back issue on the Neuton-AI project in **New**. Store the canonical documents and checklist with the coordinating repo in scoped paths. Existing task plans retain their own files. |

## Read-only evidence

| Probe | Result |
| --- | --- |
| Existing locked toolchain | Both repos resolve TypeScript 5.9.3. Existing GitHub verify was green on Back `2a42bd2` and Front `94cba6d`. |
| TS 5.9.3 with added safe access/return flags | Back reported 8 missing-return diagnostics in its test project. Front reported 167 diagnostics in its then-current app/functions project. |
| Exact Scrapy TS 7.0.2 against Neuton with no emit | Front stopped at TS5102 for removed `baseUrl`; its post-conversion TS 7 count is unknown. Back's build project with strict parity flags reported 106 TS1294 syntax diagnostics across 57 source files and 8 TS7030 missing-return diagnostics. |
| TS 7 legacy decorator emit smoke | A disposable explicit-field class compiled under `experimentalDecorators`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`. Running the emitted JS confirmed the parameter decorator executed and assigned data remained readable. This proves the shape of the conversion. |
| npm audit | Back reported 5 high and 1 critical package findings. Front reported 4 high and 4 critical package findings. Audit results can change with the registry. |
| Neuton workflows and hooks | Both repo CI workflows use Node 22 and branch-ref concurrency. GitHub reports both `main` branches unprotected. The workspace Antigravity hooks match and an installed `post-checkout` hook is present in each Git repo. |

## Implementation proof points

- Confirm TS 7 compilation of the converted Front graph and run the real Back Nest bootstrap on TS 7 output. Verify CI, deployed runtime/container or service versions where applicable, and Node 24 runtime dependency compatibility. Preserve the existing supported runtime boundary unless evidence and scope justify changing it.
- Verify the dual lockfiles, the React plugin behavior, and both TS parsers on Windows and Linux. Check actual raw vs. generated paths, Pages route aliasing, import lint, worker discovery, and front CSS coverage.
- Determine exact clean audit resolutions from the lockfile at rollout time. The audit proposed significant compatibility work across the relevant Drizzle/Zod and React Router/Vite/Vitest/jsdom dependency families.
- Verify stated status rules, merge behavior, and the 15-minute job budget with real PR runs. Report an actual control-plane or test-service failure if it blocks full enforcement.
