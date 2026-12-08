-- The space a row is delivered in when it differs from its kind's space (a reviews-flow feed
-- line and its edits in the reviews space); NULL means the kind's space.
ALTER TABLE outbox ADD COLUMN space TEXT;
