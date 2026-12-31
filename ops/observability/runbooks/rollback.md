# Matched-Revision Rollback Runbook (T56)

When a P1 alert (`neuton_p1_api_5xx_ratio`, `neuton_p1_database_failure`, etc.) correlates with a recent **Verified Releases & Rollbacks** annotation:

1. **Identify the last known good pair**: Read the previous `deployment_succeeded` marker's full `version` SHA and `deploymentId` for each affected service (`neuton-api`, `neuton-worker`, `neuton-front`).
2. **Rollback Backend (Render)**: Trigger a rollback to the matched known-good revision on Render for `neuton-api` and `neuton-worker`. Confirm both services boot cleanly (`process_started`) and emit one `deployment_succeeded` marker with `action="rollback"`.
3. **Rollback Frontend (Cloudflare Pages)**: Roll back the Cloudflare Pages deployment to the matched revision for `neuton-front` so API error/upload contracts remain paired. Confirm one `deployment_succeeded` marker with `action="rollback"`.
4. **Verify Recovery**:
   - Confirm 5xx ratio returns below 5% on **Production Overview** (`neuton-overview`).
   - Confirm no dropped telemetry replay spike occurs and usage stays within `ops/observability/usage.md` budgets.
   - Confirm P1 email resolves (`[RESOLVED][P1]`).
5. **Emergency Telemetry Kill Switch**: If telemetry export itself is degraded, disable individual signals independently via `TELEMETRY_TRACES_ENABLED=false` or `TELEMETRY_LOGS_ENABLED=false` without affecting application traffic.
