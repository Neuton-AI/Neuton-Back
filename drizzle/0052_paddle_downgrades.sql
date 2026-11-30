CREATE TABLE paddle_downgrades (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'live')),
  subscription_id text NOT NULL,
  customer_id text NOT NULL,
  solo_price_id text NOT NULL,
  effective_at timestamptz NOT NULL,
  requested_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('confirming', 'scheduled', 'failed', 'closed')),
  CHECK (effective_at > requested_at)
);

ALTER TABLE paddle_downgrades ENABLE ROW LEVEL SECURITY;
