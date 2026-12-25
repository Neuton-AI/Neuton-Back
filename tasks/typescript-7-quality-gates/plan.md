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

## Open questions

The [decision record](../../docs/spec/typescript-7-quality-gates/decisions.md) resolves the planning choices. Remaining proof points concern deployed runtime compatibility, exact audit resolutions, CI service isolation, and ruleset verification. They are assigned to checklist tasks.
