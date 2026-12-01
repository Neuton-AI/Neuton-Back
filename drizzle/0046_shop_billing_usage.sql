CREATE TABLE shop_billing (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  plan text NOT NULL DEFAULT 'free',
  environment text,
  customer_id text,
  subscription_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shop_billing_plan_check CHECK (plan IN ('free', 'solo', 'team')),
  CONSTRAINT shop_billing_environment_check CHECK (
    environment IS NOT NULL AND environment IN ('sandbox', 'live')
    OR environment IS NULL AND customer_id IS NULL AND subscription_id IS NULL
  ),
  CONSTRAINT shop_billing_customer_unique UNIQUE (environment, customer_id),
  CONSTRAINT shop_billing_subscription_unique UNIQUE (environment, subscription_id)
);
--> statement-breakpoint
CREATE TABLE receipt_usage_periods (
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  timezone text NOT NULL,
  PRIMARY KEY (shop_id, starts_at),
  CONSTRAINT receipt_usage_period_bounds CHECK (ends_at > starts_at)
);
--> statement-breakpoint
CREATE TABLE document_usage (
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kind text NOT NULL,
  document_id uuid NOT NULL,
  period_start timestamptz,
  lease_token uuid NOT NULL DEFAULT gen_random_uuid(),
  lease_until timestamptz,
  committed_at timestamptz,
  PRIMARY KEY (shop_id, kind, document_id),
  CONSTRAINT document_usage_receipt_period_fk FOREIGN KEY (shop_id, period_start)
    REFERENCES receipt_usage_periods(shop_id, starts_at) ON DELETE CASCADE,
  CONSTRAINT document_usage_kind_period CHECK (
    kind = 'receipt' AND period_start IS NOT NULL OR kind = 'recipe' AND period_start IS NULL
  ),
  CONSTRAINT document_usage_lifecycle CHECK ((committed_at IS NULL) <> (lease_until IS NULL))
);
--> statement-breakpoint
CREATE INDEX document_usage_period_idx ON document_usage (shop_id, kind, period_start);
--> statement-breakpoint
CREATE INDEX document_usage_lease_idx ON document_usage (lease_until) WHERE lease_until IS NOT NULL;
