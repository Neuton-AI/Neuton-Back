# Email Notification Routing & Privacy Runbook (T54)

- **Channel**: All P1, P2, and resolved notifications route **exclusively via email** (`neuton-ops-email` in `ops/observability/alerts/routes.yaml`).
- **Recipient configuration**: Inject `ALERT_EMAIL_TO` at Grafana provisioning time. Never commit email addresses or SMTP/API credentials to source.
- **Grouping**: Repeated events are grouped by `[alertname, severity, failure_family, service_name, deployment_environment_name]`.
- **Privacy boundary**: `ops/observability/alerts/email.tmpl` intentionally omits `shopId`, `userId`, `receiptId`, `recipeId`, `orderId`, `totalAmountMinor`, raw exception messages, and secrets from both email text and dashboard URLs. Operators pivot from the email's dashboard link into the authenticated Grafana **Incident Investigation** dashboard.
