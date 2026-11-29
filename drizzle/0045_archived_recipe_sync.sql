-- An archived recipe remains a readable document. Only physical recipe removal
-- creates a recipe tombstone. Order soft deletion keeps its existing behavior.
CREATE OR REPLACE FUNCTION track_document_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb;
  version_ms bigint;
  is_deleted boolean;
BEGIN
  row_data := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM shops WHERE id = (row_data->>'shop_id')::uuid) THEN
    RETURN NULL;
  END IF;
  version_ms := COALESCE(NULLIF(current_setting('neuton.sync_version', true), '')::bigint,
    floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint);
  is_deleted := TG_OP = 'DELETE'
    OR (TG_ARGV[0] = 'order' AND row_data->>'deleted_at' IS NOT NULL);
  INSERT INTO document_versions(shop_id, kind, id, updated_at, deleted)
    VALUES ((row_data->>'shop_id')::uuid, TG_ARGV[0], (row_data->>'id')::uuid, version_ms, is_deleted)
    ON CONFLICT (shop_id, kind, id) DO UPDATE
    SET updated_at = greatest(document_versions.updated_at + 1, EXCLUDED.updated_at), deleted = EXCLUDED.deleted;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Bump only versions backed by a retained recipe so cached tombstones refresh.
UPDATE document_versions AS version
SET deleted = false,
    updated_at = greatest(version.updated_at + 1, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
FROM recipes AS recipe
WHERE version.kind = 'recipe' AND version.deleted
  AND version.shop_id = recipe.shop_id AND version.id = recipe.id;
