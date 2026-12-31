# T09 log delivery and Checkpoint 03

Back base `ba58a813e0c2c01502cc049a6b0873db3c0ce019`. Front head `eb8ac92508804917695540e9c8e4db71fe8140bc`. Verified locally on Windows with Node v24.14.0 and npm 11.9.0.

- The compiled API and worker each produced one startup record in JSON stdout and one at a loopback OTLP receiver.
- The outage test suppressed both sinks and verified recovery sent fresh records without replaying dropped records.
- The backend suite passed 573 tests with 124 skips and zero failures. A targeted disposable PostgreSQL run passed all 51 tests in the Nest HTTP, processing commit and worker suites.
- Lint reported the existing Biome warning in the identity module. Build, regular, strict and test typechecks, and the Git whitespace check passed.

The runtime direct Loki transport has been removed. Verify Render log forwarding for the API and worker before enabling OTLP logs against the same Loki destination. The local test cannot verify hosted forwarding configuration. See [hosting.md](../hosting.md).
