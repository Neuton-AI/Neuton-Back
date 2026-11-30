CREATE TABLE paddle_adjustments (
    environment text NOT NULL,
    id text NOT NULL,
    subscription_id text NOT NULL,
    customer_id text NOT NULL,
    transaction_id text NOT NULL,
    action text NOT NULL,
    adjustment_type text,
    status text NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (environment, id),
    CONSTRAINT paddle_adjustments_environment_check CHECK (environment IN ('sandbox', 'live')),
    CONSTRAINT paddle_adjustments_action_check CHECK (action IN ('credit', 'refund', 'chargeback', 'chargeback_reverse', 'chargeback_warning', 'chargeback_warning_reverse', 'credit_reverse')),
    CONSTRAINT paddle_adjustments_type_check CHECK (adjustment_type IS NULL OR adjustment_type IN ('full', 'partial')),
    CONSTRAINT paddle_adjustments_status_check CHECK (status IN ('pending_approval', 'approved', 'rejected', 'reversed'))
);
--> statement-breakpoint
CREATE INDEX paddle_adjustments_transaction_idx ON paddle_adjustments (environment, transaction_id);
--> statement-breakpoint
ALTER TABLE paddle_adjustments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE shop_billing ADD COLUMN refund_cancel_at timestamptz;
