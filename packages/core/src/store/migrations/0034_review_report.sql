-- Review round reports of agent-review turns, one row per report, and what started each round.
CREATE TABLE review_report (
  id INTEGER PRIMARY KEY,
  turn_id INTEGER NOT NULL REFERENCES turn (id),
  verdict TEXT NOT NULL,
  review_id TEXT,
  p1 INTEGER NOT NULL,
  p2 INTEGER NOT NULL,
  p3 INTEGER NOT NULL,
  note TEXT,
  reported_sha TEXT NOT NULL,
  late INTEGER NOT NULL CHECK (late IN (0, 1)),
  author TEXT NOT NULL,
  reported_at TEXT NOT NULL
) STRICT;

CREATE INDEX review_report_turn ON review_report (turn_id, id);
CREATE UNIQUE INDEX review_report_accepted ON review_report (turn_id) WHERE late = 0;

ALTER TABLE turn ADD COLUMN started_by TEXT;
