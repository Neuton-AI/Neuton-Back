CREATE TABLE paddle_upgrades (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'live')),
  customer_id text NOT NULL,
  subscription_id text NOT NULL,
  solo_price_id text NOT NULL,
  team_price_id text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  due_now integer NOT NULL CHECK (due_now > 0),
  next_total integer NOT NULL CHECK (next_total >= 0),
  recurring_total integer NOT NULL CHECK (recurring_total >= 0),
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('quoted', 'confirming', 'declined', 'failed', 'completed')),
  CONSTRAINT paddle_upgrades_check CHECK (period_end > period_start)
);
--> statement-breakpoint
ALTER TABLE paddle_upgrades ENABLE ROW LEVEL SECURITY;
