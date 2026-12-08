# Board turn commands

Every command can return the common errors in [errors.md](errors.md). Each entry lists its other codes; their hints are there too.

### `board submit`

Purpose: Submit the task's pull request head for a turn the caller took; the turn closes; a pending result is final.
Arguments: `<turn>`, `[sha]`.
Flags: `--basis <value>`, `--from <value>`, `--reason <value>`, `--key <key>`, `--json`.
Use when: Hand in the work of a turn you took, at the pull request head. Declare tested (default), carried from a tested origin on this task, or skipped; carried requires from and reason, skipped requires reason. While the project dispatcher is in shadow mode no turn opens: the column executor submits with the task key. Outside Dev, on a task with no linked pull request, omit sha, basis and from, and give a nonblank reason to close the turn without a commit.
Avoid when: Use `board return <turn> <reason>` to send the task back to Dev instead, and `board report <turn> <sha>` for an agent-review turn.
Example: `board submit T4 9f2c4e1b7a3d5c8e0f1a2b3c4d5e6f708192a3b4 --key submit-PROJ-123-submit-pull-1432` — Submit the pull request head.
Other errors: `wrong_id_kind`, `not_found`, `turn_closed`, `not_turn_taker`, `submit_basis_invalid`, `submit_source_not_tested`, `submit_sha_required`, `head_mismatch`, `task_archived`, `idempotency_key_mismatch`, `github_unavailable`.

### `board return`

Purpose: Return the task of a turn the caller took to Dev; the reason opens a worker code block.
Arguments: `<turn>`, `<reason>`.
Flags: `--findings <value>`, `--key <key>`, `--json`.
Use when: Send the task back to Dev when the work needs code changes.
Avoid when: Use `board submit <turn> <sha>` to hand in the work instead.
Example: `board return T4 "Handle the empty list in the parser." --key return-PROJ-123-return-reviewed-1432` — Return a reviewed task to Dev.
Other errors: `wrong_id_kind`, `not_found`, `turn_closed`, `not_turn_taker`, `return_not_allowed`, `task_archived`, `idempotency_key_mismatch`.

### `board wait`

Purpose: Wait on a turn the caller took for what the Board cannot see; the Board stays quiet, then rings the holder when the wait ends. The operator can end the active wait early.
Arguments: `<turn>`.
Flags: `--for <value>`, `--reason <value>`, `--end`, `--key <key>`, `--json`.
Use when: You hold a turn. Wait only on what the Board cannot see: a busy test stand, no free slot, high machine load, someone else's deploy, an outside service you call. Give whole minutes and the reason; the Board rings you with the reason when the wait ends, and submit, return or a close ends it earlier. Waits per turn are capped by count and total time. As the operator, pass end to end a holder's active wait early; the holder is rung.
Avoid when: Use `board submit <turn> <sha>` to hand in finished work, or `board return <turn> <reason>` to send the task back to Dev. Not on your own work (review fixes, tests, checks, rebasing): work holding the turn, so a stall reaches the operator; a wait hides it. Not on what the Board watches (CI runs in any state, reviews, approvals, mergeability, merges): submit the head and stop; red checks or other needs bring a new Dev turn. If your next step needs it (you merge, or shadow mode), wait for it.
Example: `board wait T4 --for 30 --reason "waiting for a free test stand" --key wait-PROJ-123-30-minutes-1432` — Wait 30 minutes for a free test stand.
Other errors: `wrong_id_kind`, `not_operator`, `not_found`, `turn_closed`, `not_turn_taker`, `turn_wait_limit`, `no_active_wait`, `task_archived`, `idempotency_key_mismatch`.
