ALTER TABLE paddle_checkout_intents
  ADD COLUMN provider_reference uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN create_attempted_at timestamptz,
  ADD COLUMN confirmation_pending boolean NOT NULL DEFAULT false;
--> statement-breakpoint
DROP INDEX paddle_checkout_reconcile_due_idx;
--> statement-breakpoint
CREATE INDEX paddle_checkout_reconcile_due_idx ON paddle_checkout_intents (environment, reconcile_at)
  WHERE closed_at IS NULL AND (transaction_id IS NOT NULL OR create_attempted_at IS NOT NULL);
