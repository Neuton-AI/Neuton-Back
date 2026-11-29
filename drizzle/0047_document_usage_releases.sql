ALTER TABLE document_usage
  ADD COLUMN released_at timestamptz,
  DROP CONSTRAINT document_usage_lifecycle;
--> statement-breakpoint
ALTER TABLE document_usage ADD CONSTRAINT document_usage_lifecycle
  CHECK (num_nonnulls(lease_until, committed_at, released_at) = 1);
