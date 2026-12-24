-- A turn submit made right after a push, while GitHub still showed the head the board had stored
-- before the submit, waits pending for a later poll to show the submitted head. stale_head_sha is
-- that old head; NULL is every row recorded before this migration and every submit that is not
-- such a case. A pending row whose PR still shows this head past pending_until is handed back with
-- the head_mismatch hint; a pending row with NULL here settles as before.
ALTER TABLE submission ADD COLUMN stale_head_sha TEXT;
