# Review requests V1 prototype

A second kind of board project. In the usual flow a card is our pull request on its way to the
merge. Here a card is a colleague's pull request where a review is requested from the operator's
GitHub account:

1. An agent reviewer, run by a review orchestrator, reviews it and posts "request changes" or
   "approve" to GitHub.
2. The ball is then with the author. A re-request starts a new round; a new commit after our
   approval starts one by itself.
3. The card closes on merge, close, a withdrawn request, a decline by the operator, or "skipped:
   trivial change".
4. The operator watches and can act: take over, start a round, approve, decline.

The main thing to compare is the set of columns: three variants, see "Column variants".

The board header, the column, the task view shell, the history and the inbox panel are simplified
stand-ins for the app's own screen parts (`packages/web/src/board/`), copied from `board-v1-2`;
they are not proposals and the app keeps its own. Only the parts under "Proposed parts" are new.
The header lists two projects: `acme-web` (the usual flow, a note only) and `acme-web-reviews`
(this flow).

## Kit

Built on the kit of commit `d83d7a1` (`BUILD.json`: `"dirty": true` only by the files of this
slice before their commit). Exports used: `Banner`, `Button`, `Chip`, `CollapsibleSection`,
`FormRow`, `Icon`, `IconButton`, `KeyValueBox`, `Logo`, `Modal`, `React`, `ReactDOM`,
`SidePanel`, `StatusDot`, `Tabs`, `TextArea`, `ThemeSwitch`, `focusRing`, `quiet`.

## Run

```bash
pnpm ds:build
python3 -m http.server 4391 --bind 127.0.0.1 --directory design
```

Open `http://127.0.0.1:4391/prototypes/review-requests-v1/`. Stop the server when done. The
server sends no cache headers: after a rebuild, reload without the cache.

## States

Add `&theme=light` or `&theme=dark` to any URL; dark is the default. Add
`&columns=executor`, `ball` or `stage` to any URL for the column variant; `executor` is the
default, and the switch in the bottom bar changes it in place. `&marks=off` hides the "proposed"
labels. `&view=board` keeps the task view of a state closed, to see its card. An unknown value of
any parameter falls back to the first one listed.

| State                                                              | URL                          |
| ------------------------------------------------------------------ | ---------------------------- |
| Board: fourteen requests over the columns                          | `?state=default`             |
| Empty: "Nobody is waiting for your review"                         | `?state=empty`               |
| Forty requests, to judge the density                               | `?state=busy`                |
| The source of review requests cannot be read: cards frozen         | `?state=source-blind`        |
| Task view: waiting for the author, two rounds                      | `?state=task`                |
| Task view: a round is running, New round and Approve disabled      | `?state=task-running`        |
| Take over: the reason form                                         | `?state=take-over`           |
| New round: the confirmation                                        | `?state=new-round`           |
| Approve: the head and what is posted to GitHub                     | `?state=approve`             |
| Approve refused: the head moved after the form opened              | `?state=approve-stale`       |
| Decline request: the reason form                                   | `?state=decline`             |
| Taken over during a round: "Cancelling the round…"                 | `?state=cancelling`          |
| The verdict went out before the stop                               | `?state=cancelled-late`      |
| A new commit after our approval: the card is back in review        | `?state=approved-head-moved` |
| A request waits 45 min without a round: the card and its inbox row | `?state=waiting-long`        |
| Inbox: the four new kinds of item                                  | `?state=inbox`               |
| Done: every reason                                                 | `?state=done-reasons`        |

`cancelling` and `cancelled-late` open the task view; add `&view=board` for the card.
`waiting-long` opens the inbox over the board; close it at a narrow width to see the card.
Narrow screen: the same URLs at 390px; the board scrolls sideways, as the usual board does.

## Column variants

The same requests, grouped three ways. Every column head shows its count; the line under the
header counts the same in each variant.

| `columns`  | Columns                                                     | Grouped by              |
| ---------- | ----------------------------------------------------------- | ----------------------- |
| `executor` | Review · Yours · Author · Approved · Done                   | who acts on the request |
| `ball`     | Our turn · Author's turn · Approved · Done                  | whose turn it is        |
| `stage`    | Requested · Reviewing · Changes requested · Approved · Done | the stage of the review |

Where a request sits:

| Request                                  | `executor` | `ball`        | `stage`           |
| ---------------------------------------- | ---------- | ------------- | ----------------- |
| Queued, no round yet (also a draft)      | Review     | Our turn      | Requested         |
| Re-requested, the next round not started | Review     | Our turn      | Requested         |
| New commit after our approval            | Review     | Our turn      | Requested         |
| A round is running                       | Review     | Our turn      | Reviewing         |
| Taken over by the operator               | Yours      | Our turn      | Reviewing         |
| We requested changes                     | Author     | Author's turn | Changes requested |
| We approved                              | Approved   | Approved      | Approved          |
| Closed                                   | Done       | Done          | Done              |

- `executor` gives the operator's own pull requests a column, so the `yours` chip is not shown
  there. Five columns.
- `ball` has four columns. The agent's and the operator's requests share Our turn; the operator's
  carry the `yours` chip.
- `stage` splits what waits for a round from what is under review. The operator's requests sit in
  Reviewing with the `yours` chip, whether or not a round ever ran. Five columns.

## Behaviour

### Card

- Line 1: the pull request number and the title, cut to one line; the full title is the tooltip.
- Line 2, quiet: the author, the round, the head and, at the right, the time in the column.
- Marks, as they apply. Words with a dot say what runs now: `round running`, `cancelling the
round…`. Chips are facts: the last verdict (`changes requested · 2 findings`, `approved`),
  `queued`, `re-requested`, `head moved`, `yours`, `draft`.
- Only three things ask for attention, with a `warn` chip and the rail: `new commit after
approval`, `waits 45m` (longer than the threshold without a round) and a cancellation in
  flight. `head moved` is informational: new commits since our request for changes start no round.
- `queued` is left out where `re-requested` or `new commit after approval` already says why the
  card waits for a round.
- A closed request is a row: an icon for the reason, the number, the title, the time; under it the
  reason and the author. `merged before review` is the one reason in the attention tone.
- Cards are sorted by the time in the column, longest first; Done, newest first.

### Line under the header

"N wait for us · M wait for the author". "Us" is every request that is queued, under review or
taken over; approved requests are in neither figure.

### Task view

- Under the title: the author and "Open on GitHub", then the actions, then Facts, Rounds and
  History. The actions sit above the facts so a form opens in view.
- Rounds, newest first: the number, the head, the verdict, the findings by severity, "Review on
  GitHub", the start and the end, and what started it: request, re-request, new commit or
  operator.
- Actions are in two groups. "On the board": Take over, New round. "Posts to GitHub as
  <login>": Approve, Decline request; this group has a rail in the attention colour, and its form
  says what is posted in a tinted line above the button.
- Take over and Decline request need a reason. New round is a confirmation. Approve names the head
  and says "This posts an approval to GitHub as <login>".
- While a round runs, New round and Approve are disabled with a line that says why; Take over and
  Decline request stay.
- Approve is refused when the head moved after the form opened: an error says both commits and
  that nothing was posted; the form stays, now on the new head.
- Taken over during a round: a notice "Cancelling the round…" until the reviewer confirms the
  stop. If the verdict went out first, a warning says so and links the review; the pull request
  stays the operator's.

### Source not readable

A warning under the header gives the time of the last read and the cause; the cards dim and no
round starts.

## Proposed parts

| Part             | Class                      | Why proposed                                              |
| ---------------- | -------------------------- | --------------------------------------------------------- |
| Request card     | `proposed-request-card`    | The app card shows our pull request: checks, turn, links. |
| One-glance line  | `proposed-summary`         | No line of totals under the header in the app.            |
| Rounds list      | `proposed-rounds`          | New section of the task view.                             |
| Operator actions | `proposed-request-actions` | New actions; two of them post outside the board.          |
| Inbox items      | `proposed-inbox-item`      | Four new kinds of item.                                   |

Values with no token are declared at the top of `proto.css`: `--proposed-size-column-min` (four
fifths of `--size-column`). `--proposed-outline-dash` draws the "proposed" labels only.

## Not as in the system, on purpose

- A column narrows from `--size-column` down to `--proposed-size-column-min`, so five columns fit
  a 1440px window without a sideways scroll. The usual board keeps a fixed width.
- The variant switch in the bottom bar is a control of the prototype, not of the app.
- "Open #N" in an inbox item is a plain underlined button; the app has its own link to a task.

## Open questions the prototype does not answer

- What New round does on a request the operator took over, and how the operator hands one back.
- Whether Decline request is offered while a cancellation is in flight.
- Where a draft sits: here it is in the first column with a `draft` chip, and it is counted in
  "wait for us".

## Fixture

`fixture.json` holds invented requests: no real people, hosts or repositories. Shapes:

- `requests[]`: `number`, `title`, `author`, `phase` (`queued`, `running`, `author`, `approved`,
  `done`), `owner` (`agent`, or `operator` once taken over), `round` (the last round started, 0
  for none), `head`, `requestedAt`, `enteredAt` (the time in the column), `verdict`
  `{kind, findings{severity: count}}`, the flags `reRequested`, `afterApproval`, `headMoved`,
  `draft`, `cancelling`, `reason` for a closed one, `rounds[]`
  `{n, head, verdict, findings, startedAt, endedAt, startedBy, review}` and `history[]`.
- `states.<state>`: `patch` (fields laid over a request by number) and `add` (more requests).
- `inbox[]`: `kind` (`request_waiting`, `review_not_submitted`, `round_without_review`,
  `cancel_unconfirmed`), `number`, `at` and the texts.
- `waitThresholdMin`, `source`, `operator`, `repo`, `projects`.
- `busyTitles`, `busyReasons`: `app.jsx` makes the forty requests of `busy` from them.

Writes the screen needs and the prototype only imitates: take over (number, reason), start a
round (number), approve (number, the head the form opened on), decline (number, reason).

`now` is the time the ages count to.
