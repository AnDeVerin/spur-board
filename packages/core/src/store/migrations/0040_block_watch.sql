-- The comment watch of a hold opened with `--watch comment`, one row per hold block. The watch is
-- active while its block is open. `gate` is the opaque tracker position the adapter last
-- confirmed; `baseline_*` is the newest ticket comment named when the hold opened (null when the
-- ticket had none); `comment_*` is the comment that ended the hold. A real table, so
-- `board rollback` across this release restores the pre-update database backup.
CREATE TABLE block_watch (
  block_id INTEGER PRIMARY KEY REFERENCES block (id),
  gate TEXT NOT NULL,
  baseline_id TEXT,
  baseline_at TEXT,
  comment_id TEXT,
  comment_author TEXT,
  comment_at TEXT,
  comment_url TEXT,
  comment_excerpt TEXT,
  created_at TEXT NOT NULL,
  CHECK ((baseline_id IS NULL) = (baseline_at IS NULL)),
  CHECK ((comment_id IS NULL) = (comment_at IS NULL))
) STRICT;
