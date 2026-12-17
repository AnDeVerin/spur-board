-- The pull request watch of a hold opened with `--watch pr-comment`, one row per hold block. The
-- watch is active while its block is open. `repo` and `number` name the pull request linked when
-- the hold opened, `repo` in the link's letter case; `baseline_*` is the newest comment or review
-- of any author when the hold opened (null when the pull request had none); `end_*` is the entry
-- that ended the hold, or only `end_pr_state` when a close or merge ended it. A real table, so
-- `board rollback` across this release restores the pre-update database backup.
CREATE TABLE block_pr_watch (
  block_id INTEGER PRIMARY KEY REFERENCES block (id),
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  baseline_key TEXT,
  baseline_at TEXT,
  end_key TEXT,
  end_kind TEXT,
  end_state TEXT,
  end_author TEXT,
  end_at TEXT,
  end_url TEXT,
  end_pr_state TEXT,
  created_at TEXT NOT NULL,
  CHECK ((baseline_key IS NULL) = (baseline_at IS NULL)),
  CHECK ((end_key IS NULL) = (end_at IS NULL)),
  CHECK ((end_key IS NULL) = (end_kind IS NULL))
) STRICT;
