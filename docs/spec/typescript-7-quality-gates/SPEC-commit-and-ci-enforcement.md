# Spec for commit and CI enforcement

Module `commit-and-ci-enforcement` ports Scrapy's staged checks, CI jobs, security scans, and diff review. It depends on [compiler and static checks](SPEC-compiler-and-static-checks.md). Required merge statuses depend on the complete [runtime hardening](SPEC-runtime-type-hardening.md) baseline.

## Staged checks and scripts

- Both repo-local `lefthook.yml` files run Biome write and restaging ahead of staged ESLint with zero warnings and `--no-warn-ignored`. Apply exact staged paths and keep unrelated hunks intact. Match the merged globs and cover JS module extensions through ESLint. Preserve existing local hooks and fail clearly if a staged/unstaged overlap cannot be handled safely. Include the instruction to fix findings and avoid bypasses.
- Use `npx --no-install lefthook validate`, `npx --no-install lefthook install` and `npx --no-install lefthook run pre-commit`. Check empty stage sets, added/deleted/renamed files, spaces in paths, and partial staging. Time a representative small commit against the Scrapy target of about five seconds, and record findings and timing before optimizing.
- Adapt Scrapy's AST diff script to `scripts/verify-type-hardening-diff.ts` in Back and `.mjs` in Front. On the Node 24 quality toolchain, run Back's script as `node --experimental-strip-types scripts/verify-type-hardening-diff.ts` and Front's as `node scripts/verify-type-hardening-diff.mjs`. Verify the optional base argument, merge base, changed line ranges, tracked and untracked paths, and Git/tool failures. Report newly touched predicates and `Record<string, unknown>` via `npm run verify:diff -- origin/main`. Keep the script advisory and rely on ESLint's blocking predicate rule. Keep the matching existing Antigravity workspace hook local and verify its harmless and protected cases using synthetic inputs.

## GitHub status checks

Both workflows use `pull_request` and pushes to `main`, with the same PR-only jobs as Scrapy. Use Ubuntu 24.04, Node 24, lockfile-keyed npm download caching, `npm ci` even on cache hits, read-only repository permissions, no checkout credential persistence, and 15-minute job limits. Cancel only superseded runs for the same PR and workflow. Use a unique group for each push. Keep status names stable and avoid filters that would strand required checks. Preserve the existing `CI / verify` coverage for pushes.

Pin `actions/checkout` to `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1) and `actions/setup-node` to `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0) as in the reference workflow. Resolve and verify those upstream refs at implementation time. Verify any added service-image digest and external action, including nested references in repo-local actions.

| Status | Trigger | Required check behavior |
| --- | --- | --- |
| `quality-js` | PR and push | Run Biome, ESLint, TS 7 typecheck, and Knip after a successful lockfile install. Run independent steps so earlier findings leave later results visible. Include Back's test typecheck and the Front project graph. |
| `quality-dependency-audit` | PR and push | `npm audit --audit-level=high` after `npm ci`. High/critical findings or audit errors fail independently. |
| `quality-sast` | PR and push | Use pinned Opengrep 2.2.0 with release checksum verification. Run `opengrep scan --config .opengrep/rules.yml --enable-interfile --dataflow-traces --error .` with narrowly reviewed generated-file exclusions. Preserve dataflow coverage and fail on findings or scanner errors. |
| `quality-test` | PR | Front runs Vitest and `npm run check:tokens`. Back uses the existing Node suite and disposable PostgreSQL harness with a loopback Redis service for Redis-dependent cases. Avoid repeating the full suite when the harness already runs it. Fail if an expected service-backed case is unexpectedly skipped. |
| `quality-build` | PR | Run `npm run build` in an independent job and verify the existing Back dist entry points and Front Vite output. |
| `quality-workflow-lint` | PR and push | Use checksum-verified actionlint 1.7.12 from each Git root. Cover both workflows and shared workflow definitions. |
| `quality-diff-integrity` | PR | Use full history and explicitly verify the event's base and head SHAs before checkout and comparison. Run `npx --yes github:keesjanlv/orin#a1f759b58d5debeb840b02040c797ff4139d36a0 --strict --no-color --base "$PR_BASE_SHA"`. Missing history, new suppressions, weakened rules and tool errors fail the gate. |

SAST keeps Scrapy's SQL, process execution and outbound HTTP rule families where relevant. Adapt Back's trust boundaries to Nest/Express, Drizzle, PostgreSQL and its outbound clients. Adapt Front's to Pages Functions, browser fetch and first-party server-executed tooling, including the proxy's configured origin. Use harmless synthetic dataflow fixtures with inert sinks or static-only test code. Include passing fixtures for parameterized queries and fixed-origin requests. Front's SQL rule coverage is conditional on a first-party SQL sink. Full first-party scans include code outside `src/`.

## Rollout and acceptance

- [ ] Publish all seven named statuses initially as optional. Confirm independent pass/fail reporting and usable clean-cache/cached runs, PR cancellation, push grouping, job timeouts, and failure on invalid workflows or guardrail changes.
- [ ] Verify pre-commit restores unrelated unstaged content, ESLint sees the actual staged result, allow/deny and advisory fixtures behave correctly, and the PR suite exercises the expected service-backed cases. Preserve existing Git hooks and project workflow behavior.
- [ ] After all checks and existing CI pass at the same PR head, require the seven PR statuses on `main` in both repos. Verify ordinary merges are blocked by a missing or failed status. If a merge queue is already configured, verify equivalent `merge_group` coverage before making the jobs required. Limit the ruleset change to the authorized quality enforcement scope.
