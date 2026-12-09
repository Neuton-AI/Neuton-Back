ALTER TABLE receipts
  DROP CONSTRAINT receipts_scanned_or_manual_check,
  DROP COLUMN storage_path,
  DROP COLUMN content_type,
  DROP COLUMN original_filename;
--> statement-breakpoint
DROP INDEX recipes_shop_id_storage_path_unique;
--> statement-breakpoint
ALTER TABLE recipes DROP COLUMN storage_path;
