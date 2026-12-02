# Board review round commands

Every command can return the common errors in [errors.md](errors.md). Each entry lists its other codes; their hints are there too.

### `board report`

Purpose: Report the review round of an agent-review turn the caller took: verdict, review id, findings by priority and a note; a late report is only stored.
Arguments: `<turn>`, `<sha>`.
Flags: `--verdict <value>`, `--review-id <value>`, `--p1 <value>`, `--p2 <value>`, `--p3 <value>`, `--note <value>`, `--key <key>`, `--json`.
Use when: You took an agent-review turn and posted the review on GitHub, or skipped a trivial change. Report the sha you reviewed. On the current head the turn closes and the task moves, or stays in Review when the operator queued another round. Otherwise the result says late true and nothing moves: with closed false, review head and report it on the same turn. If the head of the Board was behind the reported sha, send the same report again with a new idempotency key; the same key replays the late result.
Avoid when: Use `board submit <turn> <sha>` or `board return <turn> <reason>` for a turn of any other column, and `board wait <turn>` to wait on what the Board cannot see.
Example: `board report T9 9f2c4e1b7a3d5c8e0f1a2b3c4d5e6f708192a3b4 --verdict request_changes --review-id PRR_kwDOA1 --p1 1 --p2 2 --p3 0 --note "The retry loses the error." --key report-PROJ-123-report-requested-1432` — Report requested changes with the findings by priority.
Other errors: `wrong_id_kind`, `not_found`, `not_turn_taker`, `report_invalid`, `idempotency_key_mismatch`.

### `board review cancelled`

Purpose: Confirm that the reviewer of a cancelled agent-review turn stopped; the task then leaves the cancellation.
Arguments: `<turn>`.
Flags: `--key <key>`, `--json`.
Use when: The inbox lists a turn under cancellations, or a ring says it was cancelled. Stop its reviewer first. If it already posted a review, send its report on the turn before confirming: an unreported review counts as a review by the operator.
Avoid when: Use `board report <turn> <sha>` to report a review on an open or closed turn.
Example: `board review cancelled T9 --key review-cancelled-PROJ-123-confirm-that-1432` — Confirm that the reviewer of T9 stopped.
Other errors: `wrong_id_kind`, `not_found`, `review_not_allowed`, `idempotency_key_mismatch`.
