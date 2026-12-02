-- When the orchestrator confirmed that the reviewer of a cancelled turn stopped.
ALTER TABLE turn ADD COLUMN cancel_confirmed_at TEXT;
-- Whether the operator asked for one more review round that has not opened yet.
ALTER TABLE task ADD COLUMN round_queued INTEGER NOT NULL DEFAULT 0 CHECK (round_queued IN (0, 1));
