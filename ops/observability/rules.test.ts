import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const p1 = readFileSync(new URL('./alerts/p1.yaml', import.meta.url), 'utf8');
const p2 = readFileSync(new URL('./alerts/p2.yaml', import.meta.url), 'utf8');
const routes = readFileSync(
  new URL('./alerts/routes.yaml', import.meta.url),
  'utf8',
);
const emailTemplate = readFileSync(
  new URL('./alerts/email.tmpl', import.meta.url),
  'utf8',
);

test('P1 alert rules cover all critical families, calibrate 5xx min traffic, and isolate live billing from sandbox', () => {
  for (const uid of [
    'neuton_p1_api_5xx_ratio',
    'neuton_p1_database_failure',
    'neuton_p1_quota_recovery_failed',
    'neuton_p1_live_billing_failure',
    'neuton_p1_extraction_credentials_or_credit',
  ]) {
    assert.ok(p1.includes(`uid: ${uid}`), `Missing P1 rule: ${uid}`);
  }
  // 5xx ratio requires >5% over 5m with >=20 request minimum and excludes probes
  assert.match(p1, /params: \[0\.05\]/);
  assert.match(p1, />= 20/);
  assert.match(p1, /neuton_operation_class!=\\"probe\\"/);
  // Live billing rule explicitly filters billingMode="live"
  assert.match(p1, /billingMode=\\"live\\"/);
  // Explicit missing-data and query-error handling on every rule
  assert.match(p1, /noDataState: OK/);
  assert.match(p1, /execErrState: Error/);
});

test('P2 alert rules cover latency, retries/fallback, sync resets, enrichment, and budget bands without heartbeat absence alarms', () => {
  for (const uid of [
    'neuton_p2_api_latency_p95',
    'neuton_p2_worker_retry_fallback',
    'neuton_p2_sync_reset_trend',
    'neuton_p2_enrichment_degraded',
    'neuton_p2_budget_bands',
  ]) {
    assert.ok(p2.includes(`uid: ${uid}`), `Missing P2 rule: ${uid}`);
  }
  assert.match(p2, /neuton_operation_class!=\\"stream\\"/);
  assert.match(p2, /60%\/75%\/85%\/95%/);
  assert.match(p2, /> 6000/);
  // No heartbeat / absent() missing-work alarms
  assert.equal(/\babsent\s*\(/.test(p2), false);
});

test('notification routing sends all firing and resolved alerts exclusively to email without leaking PII or credentials', () => {
  assert.match(routes, /type: email/);
  assert.match(routes, /disableResolveMessage: false/);
  assert.match(routes, /addresses: "\$\{ALERT_EMAIL_TO\}"/);
  // No Slack/PagerDuty/webhook receivers
  assert.equal(/type:\s*(slack|pagerduty|webhook|discord|opsgenie)/i.test(routes), false);
  // No hardcoded email addresses in source
  assert.equal(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(routes), false);
  assert.equal(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(emailTemplate), false);

  // Email template includes required fields and excludes customer IDs / financial totals
  assert.match(emailTemplate, /\.CommonLabels\.severity/);
  assert.match(emailTemplate, /\.CommonLabels\.service_name/);
  assert.match(emailTemplate, /\.CommonLabels\.deployment_environment_name/);
  assert.match(emailTemplate, /\.Annotations\.first_action/);
  assert.match(emailTemplate, /\.Annotations\.dashboard_url/);
  assert.match(emailTemplate, /\.Annotations\.runbook_url/);
  for (const forbidden of [
    'shopId',
    'userId',
    'totalAmountMinor',
    'customerName',
    'password',
    'token',
  ]) {
    assert.equal(
      emailTemplate.includes(`.Labels.${forbidden}`),
      false,
      `Email template must not interpolate ${forbidden}`,
    );
  }
});
