# Support & Incident Investigation Runbook (T51)

Use the **Neuton — Incident Investigation** dashboard (`neuton-investigation`) with the customer's copied `diagnosticId` or an internal safe reference (`uploadId`, `orderId`, `billingEventId`, `syncRunId`, `mutationId`).

## Investigating an Upload Without a Retained Trace

1. Select the matching `$environment` (`production`) and paste the `uploadId` into **Upload ID**.
2. Read the correlated Loki timeline across `neuton-api` and `neuton-worker`:
   - **Dispatch**: `http_request_completed` shows `queued` and `dispatchOutcome` (`queued`, `reused`, `retried`, `already_processed`, `unavailable`).
   - **Attempt history**: `worker_attempt_completed` shows fresh `jobRunId` per attempt, `attempt`/`maxAttempts`, `queueWaitMs`, `lastCompletedStage`, failed `stage`, `outcome` (`completed`, `retry_scheduled`, `terminal_failure`, `stalled`, `recovered`, `unknown`), and `failurePersisted`.
   - **Processing & persistence**: `document_processing_completed` shows `lastCompletedStage` vs failed `stage`, `documentState` (`completed`, `failed`, `processing`, `unknown`), `fallback`, and approved counts.
   - **Transaction & quota proof**: `db_transaction_settled` confirms `committed` vs `rolled_back` vs `unknown`; `quota_outcome_recorded` proves `affectedRowCount` for `committed`, `released`, `recovered`, `stale_attempt`, `already_released`, or `failed`.
3. Only click **Inspect sampled trace in Tempo** when `trace_flags="01"` is present. If `trace_flags="00"` or absent, rely on the structured Loki records — missing spans are expected for unsampled traffic.
4. Check the **Verified Releases & Rollbacks** annotation band to see if a recent revision coincided with the symptom.
