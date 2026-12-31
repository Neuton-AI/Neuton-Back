# Free-Tier Headroom & Cost Protection Model (T47)

This document defines the measurable usage model reconciling all four Grafana Cloud meters (`logs`, `traces`, `metrics`, `faro`) against verified free-tier allowances and Neuton's early operating budgets (`ops/observability/delivery.md`).

## Allowances vs Operating Budgets

| Meter | Unit | Free-Tier Allowance | Operating Budget (70%) | Projection Method |
| --- | --- | --- | --- | --- |
| Logs (Loki + Faro events) | GB / month | 50 GB | 35 GB | Elapsed bytes extrapolated to 30 days + uncertainty band |
| Traces (Tempo + browser traces) | GB / month | 50 GB | 35 GB | Elapsed bytes extrapolated to 30 days + uncertainty band |
| Metrics (Mimir) | Peak active series | 10,000 series | 6,000 series | Observed/projected peak including histogram buckets & generated labels |
| Faro Web Sessions | Sessions / month | 50,000 sessions | 35,000 sessions | Elapsed sessions extrapolated to 30 days (session IDs suppressed, no replay) |

## Action Bands & Operator Controls

All adjustments are **operator-controlled** via environment variables — never automatic remote reconfiguration. Act earlier if an internal operating budget would be exceeded before the free-tier band threshold.

| Projected Share of Allowance | Band | Operator Action |
| --- | --- | --- |
| `< 60%` | `normal` | Normal operation; no change required. |
| `60% – < 75%` | `review` | Review growth contributors (top routes, sync volume, histogram buckets). |
| `75% – < 85%` | `warn_lower_routine` | Email warning; lower routine sync/CRUD trace & browser resource sampling. |
| `85% – < 95%` | `aggressive_reduce` | Aggressively reduce low-value root trace sampling (`TELEMETRY_SAMPLE_RATE_*`). |
| `>= 95%` | `preserve_critical` | Preserve critical signals (P1 errors, billing, quota, releases); cut discretionary ingestion immediately. |

## Browser & Session Protection Invariants

- `Neuton-Front/src/lib/telemetry.ts` strips `session.id` and `x-faro-session-id` at source (`beforeSend`) and disables session persistence (`sessionStorage`/`localStorage`).
- No dropped telemetry is replayed on outage recovery (`noReplayOnOutage: true`).
- Reducing routine sampling (`routine_sync` from 5% → 1%, `crud` from 20% → 5%, browser resource sampling from 10% → 2%) reduces projected monthly trace and log bytes without dropping errors, billing, quota, or document processing outcomes (`criticalSignalsPreserved: true`).
