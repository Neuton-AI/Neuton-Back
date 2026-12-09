ALTER TABLE media_uploads
  DROP CONSTRAINT media_uploads_kind_check,
  ADD CONSTRAINT media_uploads_kind_check CHECK (kind IN ('receipt', 'recipe'));
