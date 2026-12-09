ALTER TABLE shops ALTER COLUMN country_code SET NOT NULL;
--> statement-breakpoint
ALTER TABLE general_prices
  ADD COLUMN manual_shop_id uuid CONSTRAINT general_prices_manual_shop_id_shops_id_fk REFERENCES shops(id) ON DELETE CASCADE,
  ADD CONSTRAINT general_prices_scope_check CHECK (
    (manual_shop_id IS NULL AND country_code IS NOT NULL AND sku IS NOT NULL)
    OR (manual_shop_id IS NOT NULL AND country_code IS NULL AND sku IS NULL)
  );
--> statement-breakpoint
CREATE INDEX general_prices_manual_shop_idx ON general_prices (manual_shop_id)
  WHERE manual_shop_id IS NOT NULL;
--> statement-breakpoint
DROP INDEX general_prices_legacy_material_sku_unique;
