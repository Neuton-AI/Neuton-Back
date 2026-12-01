ALTER TABLE shops ADD COLUMN sync_revision bigint NOT NULL DEFAULT 0;
ALTER TABLE document_versions ADD COLUMN change_revision bigint NOT NULL DEFAULT 0;

DROP TRIGGER shops_set_updated_at ON shops;
CREATE TRIGGER shops_set_updated_at BEFORE UPDATE ON shops
  FOR EACH ROW WHEN (OLD.sync_revision IS NOT DISTINCT FROM NEW.sync_revision)
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX document_versions_shop_change_idx
  ON document_versions (shop_id, change_revision, kind, id);

CREATE FUNCTION stamp_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Updating the shop row serializes revision allocation through commit.
  UPDATE shops SET sync_revision = sync_revision + 1 WHERE id = NEW.shop_id
    RETURNING sync_revision INTO NEW.change_revision;
  RETURN NEW;
END $$;

CREATE TRIGGER document_version_insert_revision BEFORE INSERT ON document_versions
  FOR EACH ROW EXECUTE FUNCTION stamp_document_change();
CREATE TRIGGER document_version_update_revision BEFORE UPDATE ON document_versions
  FOR EACH ROW EXECUTE FUNCTION stamp_document_change();

CREATE FUNCTION notify_shop_member_access_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('neuton_membership_changes', OLD.shop_id::text || ':' || OLD.user_id::text);
  RETURN NULL;
END $$;

CREATE TRIGGER shop_member_role_notification AFTER UPDATE OF role ON shop_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION notify_shop_member_access_change();
CREATE TRIGGER shop_member_removal_notification AFTER DELETE ON shop_members
  FOR EACH ROW EXECUTE FUNCTION notify_shop_member_access_change();
