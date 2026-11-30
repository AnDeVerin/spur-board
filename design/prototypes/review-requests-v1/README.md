# Review requests V1 prototype

A second flow of a project. In the usual flow a card is our pull request on its way to the
merge. Here a card is a colleague's pull request where a review is requested from the operator's
GitHub account:

1. An agent reviewer, run by a review orchestrator, reviews it and posts "request changes" or
   "approve" to GitHub.
2. The ball is then with the author. A re-request starts a new round; a new commit after our
   approval starts one by itself.
3. The card closes on merge, close, a withdrawn request, or "skipped: trivial change".
4. The operator watches and can act: take over, start a round, approve.

A project holds flows; flows are tabs: operator decision, 2026-11-29. The project `acme-web` has
two, Dev (the usual flow) and Reviews (this one).

Columns by executor: operator decision, 2026-11-29. Review (the agent reviews), Yours (the
operator reviews; the agent does not start), Author, Approved, Done.

The board header, the column, the task view shell, the history and the inbox panel are simplified
stand-ins for the app's own screen parts (`packages/web/src/board/`); they are not proposals and
the app keeps its own. Only the parts under "Proposed parts" are new. The header is the app's
(`board/Header.tsx`): the logo, the project switcher (a button that opens a plain list), the search
field, the `live` word and the inbox button with its count; the changes proposed to it are listed
under "Proposed parts". The search holds its text and filters nothing. The Dev tab and the
project `orbit-api` are not drawn in this slice: each shows a one-line note.

## Kit

Built on the kit of commit `d83d7a1` (`BUILD.json`: `"dirty": true` only by the files of this
slice before their commit). Exports used: `Banner`, `Button`, `Chip`, `CollapsibleSection`,
`FormRow`, `Icon`, `KeyValueBox`, `Logo`, `Modal`, `React`, `ReactDOM`,
`SidePanel`, `StatusDot`, `TabPanel`, `Tabs`, `TextArea`, `TextInput`, `ThemeSwitch`, `focusRing`, `quiet`.

## Run

```bash
pnpm ds:build
python3 -m http.server 4391 --bind 127.0.0.1 --directory design
```

Open `http://127.0.0.1:4391/prototypes/review-requests-v1/`. Stop the server when done. The
server sends no cache headers: after a rebuild, reload without the cache.

## States

Add `&theme=light` or `&theme=dark` to any URL; dark is the default. `&marks=off` hides the
"proposed" labels. `&view=board` keeps the task view of a state closed, to see its card;
`&view=task` opens it in the states that show the board first. An unknown value of any parameter
falls back to the first one listed.

| State                                                              | URL                              |
| ------------------------------------------------------------------ | -------------------------------- |
| Board: fourteen requests over the columns                          | `?state=default`                 |
| Empty: "Nobody is waiting for your review"                         | `?state=empty`                   |
| Forty requests, to judge the density                               | `?state=busy`                    |
| The source cannot be read: the board as it was then, rounds paused | `?state=source-blind`            |
| The Reviews flow in shadow mode: the line under the header         | `?state=flow-shadow`             |
| Task view, Overview: waiting for the author, two rounds            | `?state=task`                    |
| Task view, History tab                                             | `?state=task-history`            |
| Task view: a round is running, New round and Approve disabled      | `?state=task-running`            |
| Take over: the reason form                                         | `?state=take-over`               |
| New round: the confirmation                                        | `?state=new-round`               |
| Hand back: New round on a taken-over request                       | `?state=hand-back`               |
| Approve: the head and what is posted to GitHub                     | `?state=approve`                 |
| Approve refused: the head moved after the form opened              | `?state=approve-stale`           |
| Taken over during a round: "Cancelling the round…", actions off    | `?state=cancelling`              |
| A round cancelled by take-over, confirmed: no verdict              | `?state=cancelled`               |
| The verdict went out before the stop                               | `?state=cancelled-late`          |
| A new commit after our approval: the card is back in Review        | `?state=approved-head-moved`     |
| Went to draft during a round: the card is in Author with `draft`   | `?state=draft-after-round`       |
| The operator requested changes on GitHub: the card is in Author    | `?state=yours-changes-requested` |
| The operator approved on GitHub: the card is in Approved           | `?state=yours-approved`          |
| A request waits 45 min without a round: the card and its inbox row | `?state=waiting-long`            |
| Inbox: the four new kinds of item, each on its own task            | `?state=inbox`                   |
| Done: every reason                                                 | `?state=done-reasons`            |
| The project list open: each project with its flows                 | `?state=project-menu`            |
| A project with one flow, `orbit-api`: no flow tabs                 | `?state=one-flow`                |

`source-blind`, `flow-shadow`, `cancelled`, `draft-after-round`, `yours-changes-requested` and `yours-approved`
show the board; add
`&view=task` for the task view. `cancelling` and `cancelled-late` open the task view; add
`&view=board` for the card. `waiting-long` opens the inbox over the board; close it at a narrow
width to see the card. Narrow screen: the same URLs at 390px; the board scrolls sideways, as the
usual board does.

## Rules shown

Operator decisions of 2026-11-29.

- **Draft.** A draft matters only where the move is ours. A draft with no round yet, or with a
  re-request pending, stays in Review and gets no round: it sorts last, is not counted in "wait
  for us", and carries the `draft` chip and the quiet line "no round until ready"; the Facts of
  any draft have the line "Draft: rounds paused" beside the state, which keeps its own reason. If a pull request goes to draft while a round runs, that round
  finishes. Once we requested changes, a draft goes to Author as usual and only carries the
  `draft` chip.
- **Findings wording.** As the reviewer writes it: P1 and P2 block, P3 does not. A round reads
  `2 blockers: 1 P1, 1 P2 · 3 P3`; a clean one, `no findings`. The card chip is compact and has the
  blocking ones only, `changes requested · 1 P1 · 1 P2`; a round with P3 alone is an approval, so
  an approved card may read `approved · 3 P3`. History lines use the round wording.
- **Reviewer's note.** The reviewer's note is optional and high-level: one line on what happened
  to earlier findings (declined, disputed, still open, all closed). It never describes a finding;
  the details are in the pull request. It is under the findings of a round, never on the card.
  First rounds usually have none.
- **A taken-over request follows GitHub.** The operator reviews on GitHub and writes nothing on the
  board; the board reads his review. His "request changes" moves the card from Yours to Author,
  his approval to Approved, both with the `yours` chip; a re-request brings it back to Yours, not
  to Review. In Rounds such an entry is "Your review": the verdict, the head, the time and the
  link, without findings. Agent rounds keep their findings: the agent writes to GitHub and to the
  board.
- **Hand back.** `New round…` on a taken-over request hands it back to the agent and starts a
  round on the head.
- **No decline.** The board has no action to decline a request and no such Done reason.
- **Cancellation.** While a cancellation is in progress all three actions are disabled, with the
  line "Wait until the round is cancelled."
- **Header figures.** One rule for both: a draft is in neither figure, wherever it sits; approved
  and closed requests are in neither, as finished work.
- **Dispatcher mode is per flow.** The header has no dispatcher label. A flow that is not on says
  so in a line under the header, and its tab stays as it is; a flow that is on says nothing. In
  shadow mode the line reads "Shadow mode: cards are tracked, the agent does not review": requests still
  appear and follow GitHub, no round starts, no card reads `queued` or `round running`, no request
  counts as waiting too long, and `New round…` is disabled.
- **Source not readable.** The board shows what was known at the last read and nothing later. No
  round starts: `New round…`, the hand-back included, is disabled; `Approve…` is disabled too,
  because the head cannot be verified (`Approve…` is disabled while the request source is
  unreadable: operator decision, 2026-11-29); `Take over…` stays open. A line under the actions says why.
- **Alerts.** An inbox alert exists only for a task on the board, and the task shows what the
  alert says. "Open #N" opens that task from anywhere: it switches to the task's project and to
  the Reviews tab first.
- **Approve refused.** The refusal belongs to the refused attempt: after Cancel, a fresh
  `Approve…` form is on the current head, with no error.
- **Flows.** A project with more than one flow shows its flows as tabs beside the project
  switcher; a project with one flow shows none. The Reviews tab carries the count of requests that
  wait for us, so it is seen from the Dev tab. The line "N wait for us · M wait for the author"
  belongs to the Reviews tab.

## Behaviour

### Card

- Line 1: the pull request number and the title, wrapped to two lines and then cut; the full title
  is the tooltip.
- Line 2, quiet: the author, the round, the head and, at the right, the time in the column.
- Marks, as they apply. Words with a dot say what runs now: `round running`, `cancelling the
round…`. Chips are facts: the last verdict (`changes requested · 1 P1 · 1 P2`, `approved`; the
  operator's own review has no count), `queued`, `re-requested`, `head moved`, `yours`, `draft`.
- Only three things ask for attention, with a `warn` chip and the rail: `new commit after
approval`, `waits 45m` (longer than the threshold without a round) and a cancellation in
  flight. `head moved` is informational: new commits since our request for changes start no round.
- `queued` is left out where `re-requested` or `new commit after approval` already says why the
  card waits for a round. `yours` is left out in the Yours column.
- A closed request is a row: an icon for the reason, the number, the title on one line, the time;
  under it the reason and the author. `merged before review` is the one reason in the attention
  tone.
- Cards are sorted by the time in the column, longest first, paused drafts last in Review; Done,
  newest first.

### Line under the header

"N wait for us · M wait for the author". "Us" is every request that is queued, under review or
taken over and not yet answered. Drafts, approved and closed requests are in neither figure. The
column counts are plain counts of cards, drafts included.

### Task view

- Two tabs at the right of the header, before Close: Overview and History.
- Overview: the title, the author and "Open on GitHub", then the actions, then Facts and Rounds.
  The actions sit above the facts so a form opens in view.
- Rounds, newest first: the number, the head, the verdict, the findings by priority, "Review on
  GitHub", then the reviewer's note when there is one, then the start and the end and what started
  it: request, re-request, new commit or operator.
- Actions are in two groups. "On the board": Take over, New round. "Posts to GitHub as
  <login>": Approve; this group has a rail in the attention colour, and its form says what is
  posted in a tinted line above the button.
- Take over needs a reason. New round is a confirmation. Approve names the head and says "This
  posts an approval to GitHub as <login>".
- While a round runs, New round and Approve are disabled with a line that says why; Take over
  stays. On a draft New round is disabled: rounds are paused. Approve is disabled on a head
  that has our approval posted on GitHub; a verdict that only reached the board does not count.
- A round whose review is on GitHub but was not submitted to the board reads "not submitted to
  the board" and keeps the link; a round submitted with no review on GitHub reads "no review
  found on GitHub" in place of the link.
- History is read from the same facts as Overview, so every round, take-over, draft, re-request,
  new commit and close in Overview has its line. A time on another day carries its date.
- Approve is refused when the head moved after the form opened: an error says both commits and
  that nothing was posted; the form stays, now on the new head.
- Taken over during a round: a notice "Cancelling the round…" until the reviewer confirms the
  stop. Once confirmed, the round reads "cancelled by take-over · no verdict", History has the
  take-over and the stop, and the actions are those of any taken-over request. If the verdict went out first, a warning says so and links the review; the pull request
  stays the operator's and, with that review on GitHub, the card is in Author.

### Source not readable

A warning under the header gives the time of the last read and the cause; the cards dim. See
"Rules shown" for the actions.

## Proposed parts

| Part             | Class                      | Why proposed                                                                                                                                                                                                    |
| ---------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header changes   | `proposed-header`          | Changes to the app's header: the dispatcher label is removed from the header; a flow that is not on says so in a line under the header; the search is narrower and centered; the flow tabs follow the switcher. |
| Flow tabs        | `proposed-flow-tabs`       | A project with more than one flow shows its flows as tabs; a project with one flow shows none.                                                                                                                  |
| Request card     | `proposed-request-card`    | The app card shows our pull request: checks, turn, links.                                                                                                                                                       |
| One-glance line  | `proposed-summary`         | No line of totals under the header in the app.                                                                                                                                                                  |
| Rounds list      | `proposed-rounds`          | New section of the task view; findings by priority, an optional note.                                                                                                                                           |
| Operator actions | `proposed-request-actions` | New actions; one of them posts outside the board.                                                                                                                                                               |
| Inbox items      | `proposed-inbox-item`      | Four new kinds of item.                                                                                                                                                                                         |

Values with no token are declared at the top of `proto.css`: `--proposed-size-column-min` (four
fifths of `--size-column`) and `--proposed-lines-request-title` (2). `--proposed-outline-dash`
draws the "proposed" labels only. `--proposed-size-search` (36ch) is the width of the header
search. At a narrow width the label of the flow tabs is hidden: the
header has no room for it.

## Not as in the system, on purpose

- A column narrows from `--size-column` down to `--proposed-size-column-min`, so five columns fit
  a 1440px window without a sideways scroll. The usual board keeps a fixed width.
- Between 761px and 1180px the search follows the tabs instead of sitting in the middle, so the
  two do not touch.
- "Open #N" in an inbox item is a plain underlined button; the app has its own link to a task.
- `proto.css` moves the `actions` of `DS.Modal` to the right by its class names, as `board-v1-2`
  does: that is its decision "tabs sit at the right, before Close", not a pattern to copy.

## Open questions the prototype does not answer

- Whether the operator may force a round on a draft; here New round is disabled on one.

## Fixture

`fixture.json` holds invented requests: no real people, hosts or repositories. Shapes:

- `requests[]`: `number`, `title`, `author`, `phase` (`queued`, `running`, `author`, `approved`,
  `done`), `owner` (`agent`, or `operator` once taken over), `head`, `requestedAt`, `enteredAt`
  (the time in the column), the flags `reRequested`, `afterApproval`, `headMoved`, `draft`,
  `cancelling`, the times `reRequestedAt`, `headMovedAt`, `draftAt`, `takenOverAt` (with
  `takeOverReason`), `reason` for a closed one, and `rounds[]`.
- `rounds[]`: an agent round is `{n, head, verdict, findings{P1, P2, P3}, note, startedAt,
endedAt, startedBy, review}` (`note` optional; `verdict` is `running`, `changes_requested`,
  `approved` or `cancelled`); `late` marks a verdict posted before a stop, `unsubmitted` with `githubAt` a
  review on GitHub the board has no verdict for, `missing` a verdict with no review on GitHub. A
  review of the operator's own is `{by: "operator", head, verdict, at, review}`.
- Nothing is stored twice: the round number, the last verdict, the history, the header figures
  and the inbox alerts are all read from the requests and their rounds by `app.jsx`.
- `states.flow-shadow.shadowSince`: when the Reviews flow went to shadow mode.
- `states.<state>`: `patch` (fields laid over a request by number), `add` (more requests) and
  `remove` (numbers left out).
- `projects[]`: `{id, flows[]}`, the flows being `dev` and `reviews`; the requests belong to the
  `reviews` flow of `acme-web`.
- `waitThresholdMin`, `source`, `operator`, `repo`.
- `busyTitles`, `busyReasons`: `app.jsx` makes the forty requests of `busy`, rounds included, from
  them.

Writes the screen needs and the prototype only imitates: take over (number, reason), start a
round or hand back (number), approve (number, the head the form opened on).

`now` is the time the ages count to.
