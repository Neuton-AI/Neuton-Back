CREATE TABLE paddle_event_inbox (
    environment text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    occurred_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    available_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    lease_token uuid,
    lease_until timestamptz,
    processed_at timestamptz,
    PRIMARY KEY (environment, event_id),
    CONSTRAINT paddle_event_inbox_environment CHECK (environment IN ('sandbox', 'live')),
    CONSTRAINT paddle_event_inbox_lease CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
--> statement-breakpoint
CREATE INDEX paddle_event_inbox_due_idx ON paddle_event_inbox (environment, available_at, received_at)
    WHERE processed_at IS NULL;
--> statement-breakpoint
ALTER TABLE paddle_event_inbox ENABLE ROW LEVEL SECURITY;
