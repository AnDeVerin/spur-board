# Review flow

For a session of the orchestrator that runs `agent-review` (`orchestrator:agent-review`): one
turn is one review round of another author's pull request. The Board writes nothing to GitHub;
your reviewer posts the review there. Rules of the rounds:
[Review rounds](how-board-works-rounds.md).

## Run a turn

On start and on each ring, read `board inbox`, then for each `agent-review` turn, in this order:

1. Take it. A turn whose `taken` is null: keyed `board inbox ack <entries>`. Your own (`taken.by`
   is `agent:<project>/$SPUR_SESSION`, or `agent:<project>/<id>` for the session id `<id>` in a
   remote agent credential `sbra_<id>.<mac>`) needs no ack. Leave a turn held by a live session: your
   ack would take it from them. A turn whose holder session has ended stays taken, and the
   operator gets an item for it; a session of your Spur project started as the replacement
   retakes it with the same keyed ack.
2. Re-read `board inbox`. Go on only while the turn is listed there, open, with `taken.by` your
   own session. The ack reply alone proves nothing: `acked` lists every ID you sent, a closed
   turn included, and a retry with the same key replays the first reply.
3. Keep at most one reviewer per turn, tracked by its turn ID. Before you start one, make sure
   none is running for the turn (an earlier one of yours, or the ended holder's). Then look on
   GitHub for a review of this round already posted, on the turn's `head` and on the pull
   request's current head (a holder may have moved on after a push); if one was, report that
   review with the commit it names instead.
4. Start the reviewer on the pull request's current head (the turn's `head` until a push),
   outside your own session turn, so that a cancellation ring reaches you at once.
5. Before the reviewer posts, re-read `board inbox` (the turn still open and yours) and compare
   the pull request's current head on GitHub with the commit it reviewed. A push leaves the turn
   open and yours, and the inbox keeps the head the turn opened on, so a review of an older
   commit would only be stored as late. If the head moved, post nothing and review the new head.
6. Once it posts, report it (below).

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
- The holder of the turn reports a review its reviewer already posted, then confirms with keyed
  `board review cancelled <turn>`: an unreported review counts as the operator's.
- A session that is not the holder, as when the holder ended (its report would get
  `not_turn_taker`), makes sure the reviewer has stopped and confirms anyway; a posted review left
  unreported then counts as the operator's.
- Reading the ring confirms nothing; until a session confirms, the task waits.
- Never post a review after the turn was cancelled, not even one finished before the ring.
- `turn_closed` or `not_turn_taker` on a report: stop that round and re-read `board inbox`. Act
  only on a listed turn that is untaken or yours, and confirm any turn under `cancellations` once its reviewer stopped.

```sh
board inbox
board inbox ack T21 --key inbox-ack-PROJ-41-review-take-1010
board report T21 0123456789abcdef0123456789abcdef01234567 --verdict approve --review-id 2412345678 --p1 0 --p2 0 --p3 1 --note "Both earlier findings fixed." --key report-PROJ-41-review-approve-1035
board report T22 89abcdef0123456789abcdef0123456789abcdef --verdict skipped --p1 0 --p2 0 --p3 0 --key report-PROJ-42-trivial-skip-1040
board review cancelled T23 --key review-cancelled-PROJ-43-reviewer-stopped-1050
```
