# Web UI: Reviews board

The `Reviews` tab of the [Board](web-ui-board.md), for a project with the [reviews
flow](how-board-works-reviews.md). You review on GitHub; the [actions](#actions) post nothing
there.

## Figures

- The line under the header reads `N wait for us · M wait for the author`. Us counts Review and
  Yours, the author counts Author. Drafts, approved and closed requests are in neither figure.
- The `Reviews` tab carries the same N, on the Dev tab too; none at zero. The filter changes
  neither figure. In shadow mode both count by the shadow columns.

## Columns

- Review, Yours, Author, Approved and Done come from `columns.describe`, each with its count and a
  short line on who acts, whole in its tooltip. Review reads `no orchestrator bound`
  when nobody runs its rounds.
- An empty column is a spine; its tooltip has both texts. With no
  request the Board reads `Nobody is waiting for your review`.
- Longest in the column first, drafts last in Review and Author, Done newest first. No sort, manual
  order or column help.
- Columns narrow from 320px to 256px before the Board scrolls sideways. At 760px or narrower they
  stay 248px.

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
  [late report](how-board-works-rounds.md#late-reports) GitHub shows no review of never replaces
  another verdict.
- A verdict with `· board only`: the round reported it, GitHub shows no such review.
- `head moved`: new commits since our review; its tooltip says whether a round is running. Beside
  `approved` in every open column, unless `new commit after approval` shows; beside another verdict
  only in Author and Approved.
- `yours`: you own the request ([take over](how-board-works-rounds.md#take-over-and-new-round)), so
  the agent does not start; left out in the Yours column. After a take-over during a round it stays
  in Review until the stop is confirmed.
- `draft`, with `no round until ready` in Review and Yours unless a round is running or being
  cancelled.

In Author a draft card is muted by colour, never faded: a grey surface, subtle borders on the card
and its chips, and a secondary title. Every text keeps its contrast. A card that already dims, in
stale columns or for a blind source, does not change further.

Only `cancelling the round…`, `new commit after approval`, `waits` and a verdict GitHub does not
show set the attention rail; a Done row has none. `yours` is amber too, but sets no rail. Without
an attention rail, `round running` sets the blue working rail. A Done row shows its reason:
`merged`, `closed`, `request withdrawn`, `skipped: trivial change` or, in the attention colour,
`merged before review`.

## Request view

A request's [task view](web-ui-task-view.md) has the tabs **Overview** and **History**. Its header
has the column and the time in it; in shadow mode the shadow column, shadow moves counted. Overview,
top to bottom: title, author, **Open on GitHub**, notice, [actions](#actions), **Facts**, **Rounds**,
wait strip, **Why it is here**, **Turn**, **Approvals**, **Latest submission**, **Blocks** (both
only when not empty), **Comments**. Other links keep their chips beside **Open on GitHub**.
Times in Facts, Rounds and notices are UTC `hh:mm`, on another UTC day `Nov 28 12:00`.

- **Facts**: State, Draft (`rounds paused`), Round (newest taken), Head, Last verdict (no late
  one on a request you own), Ball (who acts next) and Requested, with
  `· re-requested since` while a new request waits. A task of another project has only State,
  `Waits for` (not when archived) and Review (when `missingRounds` names a round), and New round
  stays off.
- **Rounds**, newest first: number, commit of the review, verdict, findings
  (`2 blockers: 1 P1, 1 P2 · 3 P3` or `no findings`), note, **Review on GitHub**, times, who started
  it and, when the review is on another commit, the one it started on; with no report, how it ended.
  `Your review` is your own, with no number or findings.
- `not submitted to the board`: the running round has not reported our review on GitHub. Shown
  before the inbox item.
- `no review found on GitHub`: GitHub lacks the reported review. Facts names the rounds of its
  `review-missing:` items.
  `not seen on GitHub yet`: no poll looked since. Without `yet` the PR ended, so polls may
  never look.
- `reported late` or, on a cancelled round with its review on GitHub, `posted before the stop reached
the reviewer`: a [late report](how-board-works-rounds.md#late-reports).
- Notices: `Cancelling the round…` until the confirmation arrives; `The verdict went out before the
stop` when that review is on GitHub and the request is still yours.

## Actions

Each opens a form; only its button sends. Escape closes the form first, then the view.
A refusal, or why the action turned off meanwhile, shows in the form and keeps the reason. No approve
action. After a lost reply **New round…** offers the same request (**Send again**) until an answer
tells what became of it or you take over: also after you close the form or the view, or reload the
page in the same browser tab.

- **Take over…** needs a reason, kept in History. The agent starts no more rounds; a running one is
  cancelled. On a request already yours it reads `Yours` and is off.
- **New round…** starts a round on the head, or queues one more behind a running one. A request you
  own goes back to the agent, as the form says. While a round waits for the reviewer the form only
  says so and sends nothing.

Every reason an action is off is listed. Both: a round is being cancelled, the task is archived, the
PR was merged or closed when last read. New round only: shadow mode, an unreadable source, a PR not
read yet, a draft, no orchestrator bound, a dev task holds the PR. In Done with the PR open both bring the request back,
unless a dev task holds the PR: then a take-over leaves it in Done. While the daemon or live updates
are unavailable the forms do not send.

## Inbox

A [stalled review](how-board-works-blocks.md#stalled-reviews) has a title, its details, what to do and
`Open #<n>`. A row of a request opens it on its project's Reviews tab.

## Old data

- A blind pull request source shows the Board's warning and dims the cards of its repository; they
  stay links and show what was known at the last read. No new `waits` appears.
- After a failed read the columns dim, as on Dev.
- When the columns cannot be read, the Board says so and tries again.
