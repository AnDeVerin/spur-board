# Review flow

For a session of the orchestrator that runs `agent-review` (`orchestrator:agent-review`): one
turn is one review round of another author's pull request. The Board writes nothing to GitHub;
your reviewer posts the review there. Rules of the rounds:
[Review rounds](how-board-works-rounds.md).

## Take the turn

- On start and on each ring, read `board inbox`. Take each `agent-review` turn whose `taken` is
  null with keyed `board inbox ack <entries>`. Your own (`taken.by` is
  `agent:<project>/$SPUR_SESSION`) needs no ack.
- Leave a turn held by a live session or by the operator: your ack would take it from them.
- A turn whose holder session has ended stays taken, and the operator gets an item for it. A
  session of your Spur project started as the replacement retakes it with keyed
  `board inbox ack <entries>`. Before resuming, make sure the earlier reviewer has stopped and
  check whether it already posted a review on that head; if it did, report that review instead of
  reviewing again.
- Start a reviewer only for a turn the ack lists under `acked`, or that `board inbox` shows as
  yours. A turn under `alreadyHandled` that you did not hold has closed: re-read `board inbox`.
- Before the reviewer posts, re-read `board inbox` and let it post only while the turn is still
  listed as yours; otherwise stop it.
- Review the turn's `head`. Run the reviewer outside your own session turn, so that a
  cancellation ring reaches you at once.
- Keep at most one reviewer per turn, and track each running reviewer by its turn ID. A ring for
  another task sends you back to `board inbox`, where your own open turn is still listed. Before
  you start a reviewer for a turn you hold, check that none is running for it and that no review
  of it was posted on that head; if one was, report that review instead.

## Post and report

- The reviewer posts its review on GitHub, then you report it with keyed
  `board report <turn> <sha>`, `sha` being the commit it reviewed:
  - `--verdict approve` with `--p1 0 --p2 0`, or `--verdict request_changes` with `--p1` or
    `--p2` above 0; `--review-id` is the node id or the number of the posted review, and `--p1`,
    `--p2`, `--p3` count its findings by priority.
  - `--verdict skipped` for a trivial change: post nothing, every count 0 (all three flags are
    required), no review id.
  - `--note` is optional: one line up to 200 characters that says only what happened to earlier
    findings, such as which were fixed. Put no new findings there; they belong in the review.
- A result with `late: true` moved nothing. With `closed: false` the turn is still yours: review
  the Board's `head` and report it on the same turn; when that `head` was behind your `sha`, send
  the same report again with a new key. With `closed: true` there is nothing to do but confirm a
  cancelled turn.

## Stop on a cancellation

- A ring that reads `turn T<n> was cancelled`, or the turn under `cancellations` in
  `board inbox`, means the operator took the review over. Stop the reviewer at once.
- If the reviewer already posted a review, report it on the turn first: an unreported review
  counts as the operator's. Then confirm with keyed `board review cancelled <turn>`. Reading the
  ring confirms nothing; until you confirm, the task waits.
- Never post a review after the turn was cancelled, not even one finished before the ring.
- `turn_closed` or `not_turn_taker`: stop that round, re-read `board inbox` and act only on a
  listed turn that is untaken or yours.

```sh
board inbox
board inbox ack T21 --key inbox-ack-PROJ-41-review-take-1010
board report T21 0123456789abcdef0123456789abcdef01234567 --verdict approve --review-id 2412345678 --p1 0 --p2 0 --p3 1 --note "Both earlier findings fixed." --key report-PROJ-41-review-approve-1035
board report T22 89abcdef0123456789abcdef0123456789abcdef --verdict skipped --p1 0 --p2 0 --p3 0 --key report-PROJ-42-trivial-skip-1040
board review cancelled T23 --key review-cancelled-PROJ-43-reviewer-stopped-1050
```
