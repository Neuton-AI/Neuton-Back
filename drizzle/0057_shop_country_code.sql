ALTER TABLE shops
  ADD COLUMN country_code varchar(2),
  ADD CONSTRAINT shops_country_code_canonical
    CHECK (country_code ~ '^[A-Z]{2}$');
