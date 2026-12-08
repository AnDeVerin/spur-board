# Board observation rules

Part of [Blocks and escalation](how-board-works-blocks.md).

## Red default branch

`default-branch:` reads the newest of the head and seven first parents with a status or push suite.
A failed status, or a latest push check that ended outside success, neutral or skipped, is red;
branch protection is ignored. The item shows the first red SHA, its check and run. Settled reads
advance `sources[].defaultBranch.confirmedAt` in `status.get`. Without a verdict the item and the
fact stay.

## Turns without a session

`no-session:` counts `noRecipientAfterMs` from the later of the ring and the last eligible
recipient's loss. Recipients are the sessions of the column's Spur project and linked orchestrators.
There is one item per project and column, on the oldest waiting turn's task, with the count and the
minutes with no live session. Doctor's `orchestrator.sessions` warns `no live session`. A later full
gap raises it again. Closing it holds while the same oldest turn waits.

## Review rule items

`review-rule:` comes once per task, PR and head stretch. Undecided means an unknown or behind merge
state or an unreadable rule. It names the cause and the raw `mergeStateStatus`, `mergeable` and
`reviewDecision`: those of the first raise per cause when undecided, the current ones when blocked.
Undecided time elsewhere counts. A closed item stays closed in its stretch until its text, not the
raw values, changes. Drafts, conflicts, changes requested (GitHub's too) and unmet required checks
have their own reasons. `awaiting_required_reviewers` waits (set `quietAfterMs`).

## Stalled reviews

Four items watch the reviews tasks of a project with `flows.reviews.mode: on`; `shadow` raises none.

- `review-wait:` - a round is due in `agent-review` for `waitAfterMs` (default 15 min) and nobody
  took its turn, or no turn opened: no orchestrator is bound, or the last round was submitted with
  no review. A push keeps the clock. A `no-session:` item beside it says no session can be rung.
- `review-unreported:` - a verdict of ours, posted in a running round, has no report for
  `waitAfterMs`; `waitAfterMs: 0` turns both off. One per round. A verdict is approved, changes
  requested or dismissed: a comment-only review, thread replies included, never raises it. The
  quiet-turn reminder and `stuck-turn:` cover a holder that stalls.
- `review-missing:` - a report, late ones too, names a review GitHub does not show on the pull
  request (looked up by its id, on any commit) after a complete poll that started at or after the
  report. `board task` names its rounds in
  `missingRounds`.
- `review-cancel:` - a cancelled turn is not confirmed for `cancelAfterMs` (default 5 min). It ends
  with the task's archive too.

While GitHub is blind or stale, or its facts lack what an item needs, none is raised and open items
stay, unless the Board itself records the end: a take, a report (a late one only when the facts show
our reviews), a confirmation or the round's end. `review-missing:` waits for GitHub. `review-wait:`
and `review-cancel:` need Spur too. After a blind spell or a daemon restart the waits start again. A
closed item stays closed for its episode: the same wait, round, reported review or cancellation.
