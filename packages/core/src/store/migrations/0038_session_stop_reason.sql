-- A marker migration: no schema change. Session snapshots gain the stopReason key, which the
-- previous release's strict session facts schema refuses. This file changes the migration
-- count, so `board rollback` and a failed update's rollback across this release restore the
-- database backup taken before the update instead of keeping rows the older release cannot read.
SELECT 1;
