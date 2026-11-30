/**
 * Records the billing activation cutoff and seeds recipe usage once.
 * Re-running keeps the first cutoff. It does not enable checkout or quota enforcement.
 *
 * Usage: BILLING_ACTIVATION_CONFIRM=1 tsx scripts/activate-billing.ts
 * Optional: BILLING_ACTIVATION_CUTOFF=<ISO timestamp>
 */
if (process.env.PADDLE_CHECKOUT_ENVIRONMENT === 'live') {
  console.error('Refusing to seed billing activation while checkout is pointed at live.');
  process.exit(1);
}
if (process.env.BILLING_ACTIVATION_CONFIRM !== '1') {
  console.error('Set BILLING_ACTIVATION_CONFIRM=1 to record the billing activation cutoff.');
  process.exit(1);
}

const requested = process.env.BILLING_ACTIVATION_CUTOFF;
const cutoff = requested ? new Date(requested) : new Date();
if (Number.isNaN(cutoff.getTime())) {
  console.error('BILLING_ACTIVATION_CUTOFF must be an ISO timestamp.');
  process.exit(1);
}

const { db, sql } = await import('../src/db/client.js');
const { activateBilling } = await import('../src/modules/billing/activation.js');
const stored = await activateBilling(db, cutoff);
console.log(`billing activation cutoff ${stored.toISOString()}`);
await sql.end({ timeout: 5 });
