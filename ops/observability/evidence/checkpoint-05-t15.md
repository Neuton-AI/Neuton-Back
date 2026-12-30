# Checkpoint 05 after T15

API changes through `667a88a` were verified on Windows using Node 24.14.0 and npm 11.9.0. The frontend revision paired with the check was `eb8ac92508804917695540e9c8e4db71fe8140bc`.

- The direct rate-limit test retrieved the canonical 429 completion from the diagnostic ID returned by the API with tracing unsampled. The aborted request fixture produced a single aborted completion.
- Interleaved requests in `scripts/nest-identity.test.ts` retained distinct request IDs and tenant context. The isolation test took 129 ms in the initial full run.
- The disposable PostgreSQL run passed cookie authentication, session ownership and revocation, and signed download ownership checks. The combined run passed seven tests in 35.8 seconds.

See [shared verification](checkpoint-09-t27.md#backend-verification). The owner authorized continuing without an intermediate review.
