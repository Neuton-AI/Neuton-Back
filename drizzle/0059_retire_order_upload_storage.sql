ALTER TABLE media_uploads
  DROP COLUMN order_id,
  ADD CONSTRAINT media_uploads_kind_check CHECK (kind IN ('receipt', 'recipe', 'product'));

ALTER TABLE orders DROP COLUMN document_url;
