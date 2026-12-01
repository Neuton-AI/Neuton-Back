CREATE TABLE billing_rollout (
  id boolean PRIMARY KEY DEFAULT true,
  receipt_metering_starts_at timestamptz NOT NULL,
  CONSTRAINT billing_rollout_singleton CHECK (id)
);
