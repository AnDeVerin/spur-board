# Board block commands

Every command can return the common errors in [errors.md](errors.md). Each entry lists its other codes; their hints are there too.

### `board block`

Purpose: Block a task on a dependency or an external party.
Arguments: `<task>`.
Flags: `--type <value>`, `--reason <value>`, `--key <key>`, `--json`.
Use when: Record a dependency or external block.
Avoid when: Use `board ask <task> <text>` for a question.
Example: `board block PROJ-123 --type dependency --reason "Needs PROJ-120 merged first." --key block-PROJ-123-another-task-1432` — Wait for another task.
Other errors: `wrong_id_kind`, `not_found`, `task_archived`, `idempotency_key_mismatch`.

### `board hold`

Purpose: Put a task on hold while it waits for an answer from outside the Board.
Arguments: `<task>`.
Flags: `--reason <value>`, `--watch <value>`, `--key <key>`, `--json`.
Use when: Someone outside the Board (a person in the ticket, another team) has to answer, and it can take longer than a turn wait allows. Give whom the task waits for and for what. The hold stops the reminders on the open turn of its addressee, and its stall questions while that session needs input; a session error still reaches the operator; it ends when a turn of the task closes or someone unblocks it. A new hold replaces the open one. After asking in the ticket, pass watch comment (a Jira ticket or an open GitHub issue): a new comment in the ticket then ends the hold and rings the addressee. After asking a person in the task's open pull request (a draft too), pass watch pr-comment: a comment or review by a person, or a close or merge, then ends the hold and rings the addressee with the author, the kind and a link, not the text.
Avoid when: Use `board wait <turn>` for a pause of up to two hours on what the Board cannot see, and `board ask <task> <text>` for a question the Board can route.
Example: `board hold PROJ-123 --reason "Waiting for the reporter to answer in the ticket." --key hold-PROJ-123-reporter-in-1432` — Wait for the reporter to answer in the ticket.
Other errors: `wrong_id_kind`, `not_found`, `task_archived`, `ticket_not_watchable`, `pr_not_watchable`, `idempotency_key_mismatch`, `tracker_unavailable`, `pr_unavailable`.

### `board escalate`

Purpose: Pass a block on to the next addressee up the chain.
Arguments: `<block>`.
Flags: `--note <value>`, `--key <key>`, `--json`.
Use when: Escalate an open block.
Avoid when: Use `board answer <block> <text>` to answer a question.
Example: `board escalate B13 --key escalate-PROJ-123-failing-build-1432` — Escalate a failing build.
Other errors: `wrong_id_kind`, `not_found`, `block_not_open`, `wrong_block_type`, `task_archived`, `idempotency_key_mismatch`.

### `board answer`

Purpose: Answer a question; the block closes unless it is an operator conversation.
Arguments: `<block>`, `<text>`.
Flags: `--note <value>`, `--key <key>`, `--json`.
Use when: Answer an open question.
Avoid when: Use `board unblock <block>` to close without an answer.
Example: `board answer B12 "Target v2." --key answer-PROJ-123-question-1432` — Answer a question.
Other errors: `wrong_id_kind`, `not_found`, `block_not_open`, `wrong_block_type`, `task_archived`, `idempotency_key_mismatch`.

### `board unblock`

Purpose: Close a block: the work is done, a reason is given, or its author withdraws it.
Arguments: `<block>`.
Flags: `--done [ref]`, `--reason <reason>`, `--withdraw <answer>`, `--key <key>`, `--json`.
Modes by role: worker: `--done`, `--reason`, `--withdraw`; orchestrator: `--reason`, `--withdraw`.
Use when: Close an open block. Pick the mode by block type: done only for a code block, withdraw only for your own question, reason for a hold, dependency or external block; reason also closes a code block or a question that no longer applies.
Avoid when: Use `board answer <block> <text>` for a question answer.
Worker example: `board unblock B13 --done example/web#9 --key unblock-PROJ-123-fix-1432` — Unblock after a fix.
Orchestrator example: `board unblock B13 --reason "The build issue was resolved." --key unblock-PROJ-123-code-block-1432` — Explain why a code block no longer applies.
Other errors: `wrong_id_kind`, `not_found`, `block_not_open`, `wrong_block_type`, `task_archived`, `idempotency_key_mismatch`.
