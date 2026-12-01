ALTER TABLE shop_billing
  ADD COLUMN renewal_failure_id text,
  ADD COLUMN renewal_failed_at timestamptz,
  ADD CONSTRAINT shop_billing_renewal_failure_check CHECK (
    num_nonnulls(renewal_failure_id, renewal_failed_at) = 0 OR
    (num_nonnulls(renewal_failure_id, renewal_failed_at) = 2 AND payment_id IS NOT NULL)
  );
