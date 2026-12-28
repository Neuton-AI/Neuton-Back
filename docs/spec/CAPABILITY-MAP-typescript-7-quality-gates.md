# Capability map for TypeScript 7 and Scrapy quality gates

The [initiative spec](SPEC-typescript-7-quality-gates.md) defines parity for both Neuton repositories. The modules below each have their own acceptance checks. The [implementation plan](../../tasks/typescript-7-quality-gates/plan.md) sequences their work.

| Module                                                                                      | Responsibility                                                                                    | Depends on                                                                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [compiler-and-static-checks](typescript-7-quality-gates/SPEC-compiler-and-static-checks.md) | Lock the dual compilers and reproduce Scrapy's formatting, lint, typecheck, and dead-code checks. | —                                                                                                |
| [runtime-type-hardening](typescript-7-quality-gates/SPEC-runtime-type-hardening.md)         | Convert Neuton code to pass the strict rules and decode untrusted data while preserving behavior. | compiler-and-static-checks                                                                       |
| [commit-and-ci-enforcement](typescript-7-quality-gates/SPEC-commit-and-ci-enforcement.md)   | Deliver staged checks, independent GitHub statuses, security checks, and merge enforcement.       | compiler-and-static-checks. Required statuses also depend on runtime-type-hardening being green. |

Prove compiler compatibility first. Set up the gates alongside existing CI while remediation proceeds. Require checks once the complete baseline is green.
