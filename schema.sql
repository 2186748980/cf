-- D1 schema for link-collection
-- Apply with:
--   npx wrangler d1 execute link-collection-db --file=./schema.sql
-- (local dev: npx wrangler d1 execute link-collection-db --local --file=./schema.sql)
--
-- Batch 2 notes (2026-12-02):
-- * RV-01 / DB-03 RESOLVED: D1 enforces foreign keys, including
--   ON DELETE CASCADE. Cloudflare docs ("Define foreign keys"):
--   "By default, D1 enforces that foreign key constraints are valid
--   within all queries and migrations. This is identical to the
--   behaviour you would observe when setting PRAGMA foreign_keys = on
--   in SQLite for every transaction." Verified empirically on local D1
--   (miniflare, synthetic data): DELETE FROM links removed the
--   link_tags rows, DELETE FROM tags removed its link_tags rows, and
--   PRAGMA foreign_key_check returned no violations. Caveat: the
--   local test proves the miniflare behaviour; production enforcement
--   rests on the docs quoted above. DELETE handlers still remove
--   link_tags explicitly in the same batch() (belt-and-braces, zero
--   rows when the cascade already ran) so the code stays correct on
--   a plain-SQLite connection with foreign_keys off.
-- * Indexes (IDX-01): EXPLAIN QUERY PLAN on local D1 with 600
--   synthetic rows (2026-12-02, see batch-2 report) shows every
--   Batch 2 query path using an existing index — list (created_at /
--   rating / link_tags_tag), batched tag fetch (link_tags PK),
--   random COUNT+offset (no sort step), related, export. NO new
--   index was added: the only full scan found is
--   `WHERE cover_key IS NULL` (backfill-covers, Batch 3 scope), and
--   the ORDER BY created_at DESC, id DESC temp b-tree only sorts
--   <= 500 already-fetched rows. No schema change in Batch 2, so no
--   migrations/ file was needed.

CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  cover_key TEXT,
  cover_url TEXT,
  note TEXT NOT NULL DEFAULT '',
  rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  favorite INTEGER NOT NULL DEFAULT 0,
  watch_later INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0,
  seen_at TEXT,
  health_status TEXT,
  health_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS link_tags (
  link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (link_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_links_url ON links(url);
CREATE INDEX IF NOT EXISTS idx_links_created_at ON links(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_links_rating ON links(rating);
CREATE INDEX IF NOT EXISTS idx_link_tags_link ON link_tags(link_id);
CREATE INDEX IF NOT EXISTS idx_link_tags_tag ON link_tags(tag_id);

-- Seed the two tags the Space version treats specially.
-- "中文对白" is the tag the "中文" filter maps to (see app.js).
INSERT OR IGNORE INTO tags (name) VALUES ('中出');
INSERT OR IGNORE INTO tags (name) VALUES ('中文对白');
