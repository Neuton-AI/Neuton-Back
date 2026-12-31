# Checkpoint 04 after T12

Backend candidate `e56cbf3` includes the T12 transport retirement in `9733cd5`. Frontend integration was at `eb8ac92508804917695540e9c8e4db71fe8140bc` and had no changes in this checkpoint. Verified on Windows with Node 24.14.0, npm 11.9.0, and disposable PostgreSQL 18.3.

- `npm ci` installed 487 packages into the backend integration checkout's private dependency directory. The retired Loki transport is absent from both manifests.
- `npm run check:all`, `npm run build`, and `git diff --check` passed. Biome retained its existing warning on the identity module.
- `npm test` passed 575 tests, skipped 124, and failed none. This includes production boot without the legacy configuration, single-copy stdout and loopback OTLP output, and logging suppression with quiet recovery.
- The metrics test compared exported counters and histograms with traces forced on and off. Measurements agreed in both cases. The test ran in 2.1 seconds.
- Both compiled entry points emitted one startup record and one shutdown record under a slow loopback collector. The combined test ran in 9.7 seconds and enforced the process exit deadline internally.
- The disposable PostgreSQL run passed all seven tests across upload quota, upload recovery, worker settlement, and authentication.
- An additional run with a disposable Docker Redis 7 container bound to loopback and the local disposable PostgreSQL runner passed all four tests in the BullMQ retry, upload recovery, and worker settlement suites. It confirmed automatic retry retains the quota reservation, terminal failure releases it, and redelivery settles once. The test runner reported 104.3 seconds and zero skips. Both disposable services were stopped.

Confirm hosted Render stdout forwarding is disabled for the API and worker before enabling OTLP logs into the same Loki destination. See [hosting.md](../hosting.md).
