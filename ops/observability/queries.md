# Privacy-Safe Query Examples (T46)

All queries below scope explicitly by `deployment_environment_name` and `service_name`, escape user-supplied lookup values, and avoid high-cardinality stream labels.

## 1. Release & Rollback Annotations (All Four Dashboards)

```logql
{service_name=~"$service", deployment_environment_name="$environment"}
  | json
  | event="deployment_succeeded"
```

Displays `service`, `environment`, `version` (full revision), `deploymentId`, `action` (`deploy` | `rollback`), `platform` (`render` | `cloudflare_pages`), and actual completion `timestamp`.

## 2. Unsampled Diagnostic ID Lookup (No Tempo Required)

```logql
{service_name=~"$service", deployment_environment_name="$environment"}
  | json
  | diagnosticId="$diagnostic_id"
```

## 3. Sampled Cross-Service Trace Lookup (Tempo TraceQL)

```traceql
{ resource.deployment.environment.name="$environment" && trace:id="$trace_id" }
```

Pivot back to correlated logs across `neuton-api` and `neuton-worker`:

```logql
{service_name=~"neuton-api|neuton-worker", deployment_environment_name="$environment"}
  | json
  | trace_id="$trace_id"
```

## 4. Upload / Receipt Investigation Without Tempo

```logql
{service_name=~"neuton-api|neuton-worker", deployment_environment_name="$environment"}
  | json
  | uploadId="$upload_id"
```

Reconstructs HTTP dispatch (`http_request_completed`), BullMQ attempt transitions (`worker_attempt_completed`), processing stages (`document_processing_completed`), database settlement (`db_transaction_settled`), and independent quota proof (`quota_outcome_recorded`).

## 5. Unsampled HTTP Server Error Ratio (Same Population & Window)

```promql
(
  sum(increase(neuton_http_requests_total{deployment_environment_name="$environment", service_name="neuton-api", neuton_operation_class!="probe", neuton_outcome="server_error"}[5m]))
  /
  clamp_min(sum(increase(neuton_http_requests_total{deployment_environment_name="$environment", service_name="neuton-api", neuton_operation_class!="probe"}[5m])), 1)
)
and
(
  sum(increase(neuton_http_requests_total{deployment_environment_name="$environment", service_name="neuton-api", neuton_operation_class!="probe"}[5m])) >= 20
)
```

## 6. Interactive HTTP p95 Latency (Excludes Probes & SSE Streams)

```promql
histogram_quantile(
  0.95,
  sum by (le) (
    rate(neuton_http_request_duration_seconds_bucket{deployment_environment_name="$environment", service_name="neuton-api", neuton_operation_class!="probe", neuton_operation_class!="stream"}[5m])
  )
)
```

## 7. Dependency Failure Rate by Stable Capability (Optional Provider Filter)

```promql
sum by (neuton_dependency, neuton_outcome) (
  rate(neuton_dependency_operations_total{deployment_environment_name="$environment", neuton_provider=~"$provider"}[5m])
)
```

## 8. Live Billing Failures (Isolated from Sandbox)

```logql
{service_name=~"neuton-api|neuton-worker", deployment_environment_name="$environment"}
  | json
  | event="billing_event_processed"
  | billingMode="live"
  | outcome=~"failed|retry_scheduled"
```
