-- A trashed page enters the purging state before its R2 objects are removed.
-- While purge_started_at is set, restore is refused so a partially deleted page
-- cannot be brought back with missing attachments.
ALTER TABLE page ADD COLUMN purge_started_at INTEGER;

INSERT OR REPLACE INTO meta (key, value) VALUES ('migration:0004_page_purge', '1');
