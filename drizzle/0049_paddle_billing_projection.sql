ALTER TABLE shop_billing
  ADD COLUMN provider_status text,
  ADD COLUMN payment_id text,
  ADD COLUMN paid_plan text,
  ADD COLUMN paid_from timestamptz,
  ADD COLUMN paid_through timestamptz,
  ADD COLUMN access_until timestamptz,
  ADD COLUMN cancellation_at timestamptz,
  ADD COLUMN reconcile_at timestamptz,
  ADD COLUMN projection_version int NOT NULL DEFAULT 0,
  ADD CONSTRAINT shop_billing_payment_unique UNIQUE (environment, payment_id),
  ADD CONSTRAINT shop_billing_paid_period_check CHECK (
    num_nonnulls(payment_id, paid_plan, paid_from, paid_through) = 0 OR
    (num_nonnulls(payment_id, paid_plan, paid_from, paid_through) = 4
      AND paid_plan IN ('solo', 'team') AND paid_through > paid_from)
  );
--> statement-breakpoint
CREATE INDEX shop_billing_reconcile_due_idx ON shop_billing (environment, reconcile_at) WHERE reconcile_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE paddle_checkout_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops (id) ON DELETE CASCADE,
  owner_id uuid REFERENCES users (id) ON DELETE SET NULL,
  environment text NOT NULL,
  price_id text NOT NULL,
  customer_id text NOT NULL,
  transaction_id text,
  reconcile_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CONSTRAINT paddle_checkout_environment_check CHECK (environment IN ('sandbox', 'live')),
  CONSTRAINT paddle_checkout_transaction_unique UNIQUE (environment, transaction_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX paddle_checkout_open_shop_idx ON paddle_checkout_intents (shop_id) WHERE closed_at IS NULL;
--> statement-breakpoint
CREATE INDEX paddle_checkout_reconcile_due_idx ON paddle_checkout_intents (environment, reconcile_at)
  WHERE closed_at IS NULL AND transaction_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE paddle_checkout_intents ENABLE ROW LEVEL SECURITY;
