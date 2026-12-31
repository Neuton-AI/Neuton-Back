# Checkpoint 09 after T27

Backend candidate `038d8da` contains the three adapter tasks. The frontend revision paired with the check was `eb8ac92508804917695540e9c8e4db71fe8140bc`. Checks used Node 24.14.0, npm 11.9.0, and synthetic inputs on Windows.

- Enrichment tests distinguished concurrent empty matches from degraded timeout fallback and kept the two caller contexts separate.
- The storage fixture observed signing, upload, download, metadata inspection, conversion, and deletion. It verified bounded failures and measured unsampled counters and durations while checking the serialized output for planted private values. The storage test took 499 ms in the initial full run. Disposable PostgreSQL also verified signed download ownership.
- Billing fixtures counted outbound attempts, including retries, and verified equivalent classifications in sandbox and simulated live modes without external requests.
- The extraction fixture preserved the same dependency, operation, outcome, and reason for Google and OpenAI provider labels. A filter on capability, operation, and reason selects both fixtures. Hosted Grafana field mapping and query execution remain open.

## Backend verification

- `npm run check:all` passed lint, all three typechecks, and dead-code analysis after the unused exports were removed. Biome reported the existing identity-module warning. Scoped Biome and ESLint hooks passed for the two subsequent test-only changes.
- `npm run build` and `npm test` passed. The default test runner completed in 182.0 seconds with 606 passes, zero failures, and 126 skips. A circuit breaker fixture used a controlled clock, and the two loopback fixtures received longer setup deadlines after earlier runs showed timing failures. The slow-collector startup and shutdown test passed in 10.5 seconds with the original shutdown deadline.
- Targeted disposable PostgreSQL runs passed all eight tests across the compiled driver, signed download, authentication, and transaction settlement suites. The broader PostgreSQL run and optional successful iPhone HEIC fixture remain open. The storage fixture exercised malformed HEIC input locally.
- The owner authorized continuing without an intermediate review.

Confirm hosted Render stdout forwarding is disabled for the API and worker before enabling OTLP logs into the same Loki destination. See [hosting.md](../hosting.md).
