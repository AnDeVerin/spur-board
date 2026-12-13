# Web UI: review request card

Part of [Web UI: Reviews board](web-ui-reviews.md).

## Request card

Number, title and author (whole on hover), round once one was taken, head, time in the column. The number opens the pull request on GitHub in a new tab, on a Done row and a dimmed card too; a click or Enter elsewhere opens the task view.
Marks that apply:

- `cancelling the round…`: you took over during a round; the stop is not confirmed. A Done row
  shows it too.
- `round running`: a reviewer took the round. `re-requested`: the author asked again.
- `queued`: an agent round is due, or you asked for one, and it has not started. Left out in shadow
  mode, on a draft, and beside `new commit after approval`, `re-requested` or `waits`, so its
  absence does not mean no round is due.
- `new commit after approval`: a round is due because the head moved after our approval. Never on
  a draft.
- `waits <age>`: a due round has not started for `flows.reviews.waitAfterMs` (15 minutes by
  default) or longer. Never in shadow mode, with 0, or on a draft.
- The latest verdict: `changes requested · 1 P1 · 1 P2`, `approved` or `approved · 3 P3`. Your own
  review on GitHub has no counts. `review dismissed`: dismissed on GitHub. On a
  request the agent reviews, your own review adds `Your review`, a dismissed one too. A
  [late report](how-board-works-late-reports.md#late-reports) GitHub shows no review of never replaces
  another verdict.
- A verdict with `· board only`: the round reported it, GitHub shows no such review.
- `head moved`: new commits since our review; its tooltip says whether a round is running. Beside
  `approved` in every open column, unless `new commit after approval` shows; beside another verdict
  only in Author and Approved.
- `yours`: you own the request ([take over](how-board-works-rounds.md#take-over-and-new-round)), so
  the agent does not start; left out in the Yours column. After a take-over during a round it stays
  in Review until the stop is confirmed.
- `on hold`: an open [hold](how-board-works-holds.md), as on a dev card; tooltip:
  `On hold since <time> by <author>: <reason>`. A Done row shows it too.
- `draft`, with `no round until ready` in Review and Yours unless a round is running or being
  cancelled.

In Author a draft card is muted by colour, never faded: a grey surface, subtle borders on the card
and its chips, and a secondary title. Every text keeps its contrast. A card that already dims, in
stale columns or for a blind source, does not change further.

Only `cancelling the round…`, `on hold`, `new commit after approval`, `waits` and a verdict GitHub
does not show set the attention rail; a Done row has none. `yours` is amber too, but sets no rail. Without
an attention rail, `round running` sets the blue working rail. A Done row shows its reason:
`merged`, `closed`, `request withdrawn`, `skipped: trivial change` or, in the attention colour,
`merged before review`.
