-- Who reviews a reviews task: the agent, or the operator who took it.
ALTER TABLE task ADD COLUMN review_owner TEXT NOT NULL DEFAULT 'agent';
