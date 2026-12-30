# Checkpoint 08 after T24

Verified T22 through T24 on Windows using Node 24.14.0, npm 11.9.0, and disposable PostgreSQL 18.3. The frontend revision paired with the check was `eb8ac92508804917695540e9c8e4db71fe8140bc`.

- The compiled `scripts/db-telemetry.integration.test.ts` fixture passed in 14.0 seconds, including the expected `BEGIN`, `SAVEPOINT`, `SELECT`, `ROLLBACK_TO`, and `COMMIT` sequence. The loopback collector captured the Postgres.js queries and pg listener spans. The fixture checks that sampled spans omit raw SQL and private values and that database metrics survive an unsampled trace.
- The disposable `scripts/processing-commit.test.ts` checks passed. They independently read persisted state after a rollback, and verify acknowledged commit, acknowledged rollback, and unknown settlement as distinct outcomes.
- Extraction fixtures verified equivalent normalized failures for Google and OpenAI labels. A controlled clock made the circuit breaker transition test independent of host scheduling.

See [shared verification](checkpoint-09-t27.md#backend-verification). The owner authorized continuing without an intermediate review.
