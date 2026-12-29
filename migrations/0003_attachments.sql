-- Attachment bytes live in R2 (binding ATTACHMENTS); D1 keeps only metadata.
CREATE TABLE IF NOT EXISTS attachment (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES page(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'svg', 'pdf', 'html', 'text', 'file')),
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_by TEXT REFERENCES app_user(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachment_page_idx ON attachment(page_id);
CREATE INDEX IF NOT EXISTS attachment_created_idx ON attachment(created_at);

INSERT OR REPLACE INTO meta (key, value) VALUES ('migration:0003_attachments', '1');
