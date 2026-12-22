-- Named read-only credentials of external integrations, apart from `operator_token` so that the
-- operator token check can never return one. Columns mean what they mean there; `expires_at` is the
-- end of a pending request. `projects` is a JSON array of the project ids the token may read, fixed
-- at approval. `valid_until` is when an approved token stops working; NULL means it has no expiry.
-- A name lives in at most one of the two tables; the request transaction checks it.
CREATE TABLE integration_token (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  hash TEXT NOT NULL UNIQUE,
  folder TEXT NOT NULL,
  host TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  item_id INTEGER NOT NULL REFERENCES operator_item (id),
  approved_at TEXT,
  last_used_at TEXT,
  projects TEXT NOT NULL,
  valid_until TEXT
) STRICT;

CREATE INDEX integration_token_status_expiry ON integration_token (status, expires_at);
