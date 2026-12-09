ALTER TABLE orders DROP COLUMN deleted_at;
--> statement-breakpoint
ALTER TABLE orders ADD CONSTRAINT orders_cancellation_details_check CHECK (
    (status = 'cancelled' AND cancellation_made_items IS NOT NULL AND cancelled_at IS NOT NULL)
    OR (status <> 'cancelled' AND cancellation_made_items IS NULL AND cancelled_at IS NULL AND cancelled_by_user_id IS NULL)
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION track_document_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb;
  version_ms bigint;
BEGIN
  row_data := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM shops WHERE id = (row_data->>'shop_id')::uuid) THEN
    RETURN NULL;
  END IF;
  version_ms := COALESCE(NULLIF(current_setting('neuton.sync_version', true), '')::bigint,
    floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint);
  INSERT INTO document_versions(shop_id, kind, id, updated_at, deleted)
    VALUES ((row_data->>'shop_id')::uuid, TG_ARGV[0], (row_data->>'id')::uuid, version_ms, TG_OP = 'DELETE')
    ON CONFLICT (shop_id, kind, id) DO UPDATE
    SET updated_at = greatest(document_versions.updated_at + 1, EXCLUDED.updated_at), deleted = EXCLUDED.deleted;
  RETURN NULL;
END $$;
