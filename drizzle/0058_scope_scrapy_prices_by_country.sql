ALTER TABLE general_prices
  ADD COLUMN country_code varchar(2),
  ADD CONSTRAINT general_prices_country_code_canonical
    CHECK (country_code ~ '^[A-Z]{2}$');
--> statement-breakpoint

CREATE UNIQUE INDEX general_prices_country_material_sku_unique
  ON general_prices (country_code, raw_material_name, sku);
--> statement-breakpoint

CREATE UNIQUE INDEX general_prices_legacy_material_sku_unique
  ON general_prices (raw_material_name, sku)
  WHERE country_code IS NULL;
--> statement-breakpoint

DROP INDEX general_prices_material_sku_unique;
