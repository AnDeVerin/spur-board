// The Reviews board on fixture data: one builder plays each request through the real flow, and the
// three scenarios differ in their requests and the flow's mode.
// `reviews-board` also feeds the README pictures `docs/images/reviews-dark.png`, `reviews-light.png`
// and `reviews-request.png`. Recipe: `pnpm stand seed reviews-board`, then `pnpm stand wait
// scenario`; open the stand webUrl with `?flow=reviews` in gstack browse, set localStorage
// `board-theme` to dark then light and `screenshot --viewport` each at 1680x800, tall enough for
// the draft last in Author; for the request view open
// `?flow=reviews&open=stand-org%2Fboard%2314` (the `re-requested` request) in the dark theme at
// 960x860. Shrink each to a 256-colour palette with ffmpeg (`palettegen`,
// `paletteuse=dither=none`, `-pred mixed`).
import { createHash } from 'node:crypto';
import type { ReviewsDoneReason } from '@spur-board/contracts';
import { issueKey, openIssues, settledUnless } from './helpers.ts';
import type { Board, Scenario, ScenarioFakes } from './index.ts';

const REPO = 'stand-org/board';
const REVIEWER = 'stand-reviewer';
const AUTHORS = ['stand-colleague', 'stand-teammate'];
// Issue #1 is the dev task; the pull requests follow, as GitHub numbers both in one space.
const FIRST_PR = 2;
const TURN_WAIT_MS = 20_000;
// Between two groups of requests, so their ages differ. It stays under the Spur source's stale
// window (2 s by `staleMultiplier` 1000).
const GROUP_SHIFT_MS = 25 * 60_000;

/** Findings by priority: P1, P2, P3. With no P1 and no P2 the round approves. */
type Findings = readonly [p1: number, p2: number, p3: number];

/**
 * One step of a request:
 * - `take`: the orchestrator takes the open round turn; `skip` reports it as a trivial change;
 * - `{ round }`: a review on GitHub and its report, with the reviewer's `note` if given;
 *   `{ unposted }`: a report that names a review GitHub does not show; `unreported`: a review on
 *   GitHub the running round does not report;
 * - `{ own }`: the operator's own review on GitHub, which no round reports, whether or not one is
 *   running;
 * - `takeOver`: the operator takes the request over, which cancels a running round; `{ late }`: the
 *   review and its report that went out before the stop; `confirm`: the orchestrator confirms it;
 * - `again`: a new head and a new request to us;
 * - `{ baseMerge }`: a merge of the base into the PR, a new head with an unchanged diff; `carry`
 *   moves the reviews on the old head to it, `keep` leaves them;
 * - the rest are the GitHub fake's verbs, `withdraw` the removed request.
 */
type Step =
  | 'take'
  | 'skip'
  | { round: Findings; note?: string }
  | { unposted: Findings }
  | { late: Findings }
  | 'unreported'
  | { own: 'APPROVED' | 'CHANGES_REQUESTED' }
  | 'takeOver'
  | 'confirm'
  | 'again'
  | { baseMerge: 'carry' | 'keep' }
  | 'push'
  | 'draft'
  | 'withdraw'
  | 'merge'
  | 'close';

export interface Request {
  /** Its name in the scenario's `prs`. */
  name: string;
  title: string;
  /** Created as a draft. */
  draft?: true;
  steps: readonly Step[];
  /** The column the task ends in, the shadow one in shadow mode. */
  column: 'agent-review' | 'yours' | 'author' | 'approved' | 'done';
  done?: ReviewsDoneReason;
}

/** A request being played: its pull request as the fake now has it. */
interface Live {
  request: Request;
  number: number;
  key: string;
  pushes: number;
  reviews: number;
  /** The round turn it took last. */
  turn?: string;
}

const prKey = (number: number): string => `${REPO}#${String(number)}`;

const headOf = ({ key, pushes }: Live): string =>
  createHash('sha1')
    .update(`${key}:${String(pushes)}`)
    .digest('hex');

/** Takes the open turn of each request, once each has one on its head. */
async function takeTurns(board: Board, taken: readonly Live[]): Promise<void> {
  if (taken.length === 0) return;
  await board.until(
    `round turns on ${taken.map(({ key }) => key).join(', ')}`,
    TURN_WAIT_MS,
    async () => {
      const { turns } = await board.call('orchestrator', 'inbox.get', {});
      for (const live of taken) {
        const turn = turns.find(({ task, head }) => task === live.key && head === headOf(live));
        if (turn === undefined) return false;
        live.turn = turn.id;
      }
      return true;
    },
  );
  await board.call(
    'orchestrator',
    'inbox.ack',
    { entries: taken.map(({ turn }) => ({ id: turn ?? '' })) },
    `take-${taken.map(({ turn }) => turn ?? '').join('-')}`,
  );
}

/** Reports the round `live` took; a report the board judges other than `late` breaks the scenario. */
async function report(
  board: Board,
  live: Live,
  found: Findings | 'skipped',
  { late = false, ...more }: { reviewId?: string; note?: string | undefined; late?: boolean } = {},
) {
  const [p1, p2, p3] = found === 'skipped' ? [0, 0, 0] : found;
  const verdict = found === 'skipped' ? 'skipped' : p1 + p2 > 0 ? 'request_changes' : 'approve';
  const turn = live.turn ?? '';
  const answer = await board.call(
    'orchestrator',
    'review.report',
    {
      turn,
      sha: headOf(live),
      verdict,
      p1,
      p2,
      p3,
      ...more,
    },
    `report-${turn}`,
  );
  if (answer.late !== late)
    throw new Error(`the report of ${turn} on ${live.key} is ${answer.late ? '' : 'not '}late`);
}

/** Plays `step` on `live`, `take` aside, which `playGroup` batches. */
async function play(board: Board, fakes: ScenarioFakes, live: Live, step: Step): Promise<void> {
  const github = (verb: string, args: object = {}) =>
    fakes.github(verb, { repo: REPO, number: live.number, ...args });
  const review = async (state: string): Promise<string> => {
    await github('review', { state, author: REVIEWER });
    live.reviews += 1;
    return `PRR_${String(live.number)}_${String(live.reviews - 1)}`;
  };
  const push = async () => {
    live.pushes += 1;
    await github('push', { sha: headOf(live) });
  };
  if (typeof step === 'object') {
    if ('own' in step) await review(step.own);
    else if ('baseMerge' in step) {
      live.pushes += 1;
      await github('base-merge', {
        sha: headOf(live),
        carryReviews: step.baseMerge === 'carry',
      });
    } else if ('unposted' in step)
      await report(board, live, step.unposted, {
        reviewId: `PRR_${String(live.number)}_unposted`,
      });
    else {
      const late = 'late' in step;
      const found = late ? step.late : step.round;
      const reviewId = await review(found[0] + found[1] > 0 ? 'CHANGES_REQUESTED' : 'APPROVED');
      await report(board, live, found, { reviewId, late, ...(late ? {} : { note: step.note }) });
    }
    return;
  }
  switch (step) {
    case 'take':
      return;
    case 'takeOver':
      await board.call(
        'operator',
        'review.take',
        { task: live.key, reason: 'I review this one myself.' },
        `take-over-${live.key}`,
      );
      return;
    case 'confirm':
      await board.call(
        'orchestrator',
        'review.cancelled',
        { turn: live.turn ?? '' },
        `confirm-${live.turn ?? ''}`,
      );
      return;
    case 'unreported':
      await review('CHANGES_REQUESTED');
      return;
    case 'skip':
      return report(board, live, 'skipped');
    case 'push':
      return push();
    case 'again':
      await push();
      await github('request-review', { reviewer: REVIEWER });
      return;
    case 'withdraw':
      await github('remove-review-request', { reviewer: REVIEWER });
      return;
    case 'draft':
    case 'merge':
    case 'close':
      await github(step);
  }
}

/** Creates the group's pull requests and plays their steps side by side, one poll per step. */
async function playGroup(
  board: Board,
  fakes: ScenarioFakes,
  requests: readonly Request[],
  first: number,
): Promise<Live[]> {
  const lives = requests.map((request, index): Live => {
    const number = first + index;
    return { request, number, key: prKey(number), pushes: 0, reviews: 0 };
  });
  for (const live of lives)
    await fakes.github('create', {
      repo: REPO,
      number: live.number,
      // `create` requests stand-reviewer and records the request event.
      seed: {
        title: live.request.title,
        author: { login: AUTHORS[live.number % AUTHORS.length] },
        headRefOid: headOf(live),
        isDraft: live.request.draft === true,
      },
    });
  await board.poll();
  const waves = Math.max(...requests.map(({ steps }) => steps.length));
  for (let wave = 0; wave < waves; wave += 1) {
    await takeTurns(
      board,
      lives.filter(({ request }) => request.steps[wave] === 'take'),
    );
    for (const live of lives) {
      const step = live.request.steps[wave];
      if (step !== undefined) await play(board, fakes, live, step);
    }
    await board.poll();
  }
  return lives;
}

/** A scenario whose reviews flow runs in `mode` with `groups` of requests, the oldest first. */
export function boardOf(
  name: string,
  summary: string,
  mode: 'on' | 'shadow',
  groups: readonly (readonly Request[])[],
): Scenario {
  const requests = groups.flat();
  return {
    name,
    summary,
    config: {
      stand: { flows: { reviews: { mode, reviewerLogin: REVIEWER, orchestrator: 'stand-qa' } } },
    },
    async seed(board, fakes) {
      await openIssues(fakes, 1);
      const prs: Record<string, string> = {};
      let first = FIRST_PR;
      for (const [index, group] of groups.entries()) {
        if (index > 0) await board.shiftClock(GROUP_SHIFT_MS);
        for (const { request, key } of await playGroup(board, fakes, group, first))
          prs[request.name] = key;
        first += group.length;
      }
      return {
        tasks: { dev: issueKey(1) },
        prs,
        sessions: { orchestrator: board.roles.orchestrator },
      };
    },
    async settled({ board }) {
      const polled = await board.check('sources-polled');
      if (!polled.ok) return polled;
      const { tasks } = await board.call('operator', 'status.get', { project: 'stand' });
      return settledUnless(
        requests.flatMap(({ name: request, column, done }, index) => {
          const key = prKey(FIRST_PR + index);
          const row = tasks.find((task) => task.key === key);
          const worked = mode === 'shadow' ? row?.shadowColumn : row?.column;
          return worked === column && row?.doneReason === done
            ? []
            : [
                `${request} ${key} is in ${worked ?? 'nothing'} (${row?.doneReason ?? 'not done'}), not ${column} (${done ?? 'not done'})`,
              ];
        }),
      );
    },
  };
}

export const request = (
  name: string,
  column: Request['column'],
  title: string,
  steps: readonly Step[],
  more: Pick<Request, 'draft' | 'done'> = {},
): Request => ({ name, column, title, steps, ...more });

/** A request that ends in Done for `done`. */
const ended = (name: string, done: ReviewsDoneReason, title: string, steps: readonly Step[]) =>
  request(name, 'done', title, steps, { done });

// Two rounds of ours, then the operator takes the request over and the author asks again.
const TAKEN_OVER: readonly Step[] = [
  'take',
  { round: [0, 5, 2] },
  'again',
  'take',
  {
    round: [0, 5, 4],
    note: '3 findings from round 1 are still open, the author has not replied',
  },
  'takeOver',
  'again',
];

const OLDEST: readonly Request[] = [
  request('draft', 'agent-review', 'New onboarding checklist', [], { draft: true }),
  request('head-moved', 'author', 'Split the invoice PDF renderer into layout and output', [
    'take',
    { round: [1, 2, 2] },
    'push',
  ]),
  request('approved-p3', 'approved', 'Remove the legacy feature flag client', [
    'take',
    { round: [0, 2, 1] },
    'again',
    'take',
    { round: [0, 0, 3] },
  ]),
  request('yours', 'yours', 'Rate limit for the public search API', TAKEN_OVER),
  request('yours-changes-requested', 'author', 'Server-side filters for the public search API', [
    ...TAKEN_OVER,
    { own: 'CHANGES_REQUESTED' },
  ]),
  request('yours-approved', 'approved', 'Cursor paging for the public search API', [
    ...TAKEN_OVER,
    { own: 'APPROVED' },
  ]),
];

const MIDDLE: readonly Request[] = [
  request('changes-requested', 'author', 'Fix the flaky retry in the upload queue', [
    'take',
    { round: [1, 2, 1] },
    'again',
    'take',
    { round: [1, 1, 0] },
  ]),
  request('draft-after-round', 'author', 'Move checkout totals to the pricing service', [
    'take',
    'draft',
    { round: [0, 2, 0] },
  ]),
  request('own-review', 'author', 'Dark theme for the settings page', [
    { own: 'CHANGES_REQUESTED' },
  ]),
  request(
    'board-only',
    'author',
    'Keyboard shortcuts for the order list, with a help panel and a setting to turn them off',
    ['take', { unposted: [0, 1, 0] }],
  ),
  request('approved', 'approved', 'Typed errors in the billing client', [
    'take',
    { round: [0, 0, 0] },
  ]),
];

// Last, so no round waits longer than `waitAfterMs` and no weekly archive slot passes over Done.
const NEWEST: readonly Request[] = [
  request('new-commit', 'agent-review', 'Paginate the audit log export', [
    'take',
    { round: [0, 0, 0] },
    'push',
  ]),
  request('re-requested', 'agent-review', 'Retry policy for the webhook sender', [
    'take',
    { round: [0, 2, 1] },
    'again',
  ]),
  request('running', 'agent-review', 'Read replicas for the reporting queries', ['take']),
  request('queued', 'agent-review', 'Cache invalidation for the product list', []),
  ended('merged', 'merged', 'Index for the orders-by-customer query', [
    'take',
    { round: [0, 0, 0] },
    'merge',
  ]),
  ended('closed', 'closed', 'Experiment: server-side cart rendering', [
    'take',
    { round: [1, 0, 0] },
    'close',
  ]),
  ended('withdrawn', 'request_withdrawn', 'Health endpoint for the worker pool', ['withdraw']),
  ended('skipped', 'skipped', 'Bump the date library to 4.2', ['take', 'skip']),
  ended('merged-before-review', 'merged_before_review', 'Hotfix: null total in the order summary', [
    'merge',
  ]),
];

export const reviewsBoard = boardOf(
  'reviews-board',
  `The Reviews board with a request in each state: Review (queued, running, re-requested, a new commit after our approval, a draft), Yours, Author and Approved with agent and operator verdicts, and Done with each reason. Reviews flow on, reviewer ${REVIEWER}, stand-qa bound.`,
  'on',
  [OLDEST, MIDDLE, NEWEST],
);

const TITLES = [
  'Move the session store to the shared cache',
  'Validate webhook signatures before parsing',
  'Split the report builder by section',
  'Stream large CSV exports',
  'Drop the unused thumbnails bucket',
  'Guard the price rounding against negative totals',
  'Add tracing to the checkout saga',
  'Unify date formatting in emails',
  'Lazy-load the analytics panel',
  'Tighten the upload size limits',
  'Rework the retry backoff in the mailer',
  'Remove dead routes from the admin app',
];

/** `count` requests of one kind, titled from `TITLES`; `of` gives the steps and the end of each. */
const many = (
  kind: string,
  count: number,
  of: (index: number) => Pick<Request, 'steps' | 'column' | 'done'>,
): Request[] =>
  Array.from({ length: count }, (_, index) => ({
    name: `${kind}-${String(index + 1)}`,
    title: TITLES[(count + index) % TITLES.length] ?? '',
    ...of(index),
  }));

/** `rounds` rounds of ours, each asked for again but the last, which ends with `last`. */
const rounds = (count: number, last: Findings): Step[] => [
  ...Array.from({ length: count - 1 }, (_, index): Step[] => [
    'take',
    { round: [index % 2, 1, 0] },
    'again',
  ]).flat(),
  'take',
  { round: last },
];

const DONE: readonly Pick<Request, 'steps' | 'column' | 'done'>[] = [
  { steps: [...rounds(2, [0, 0, 0]), 'merge'], column: 'done', done: 'merged' },
  { steps: [...rounds(1, [0, 0, 1]), 'merge'], column: 'done', done: 'merged' },
  { steps: [...rounds(1, [1, 0, 0]), 'close'], column: 'done', done: 'closed' },
  { steps: ['withdraw'], column: 'done', done: 'request_withdrawn' },
  { steps: ['take', 'skip'], column: 'done', done: 'skipped' },
];

const busyAuthor = many('author', 12, (index) => ({
  steps: [
    ...rounds(1 + (index % 3), [index % 2, 1 + (index % 2), 0]),
    ...(index % 4 === 3 ? (['push'] as const) : []),
  ],
  column: 'author',
}));
const busyApproved = many('approved', 6, (index) => ({
  steps: rounds(1 + (index % 2), [0, 0, index % 3]),
  column: 'approved',
}));

export const reviewsBoardBusy = boardOf(
  'reviews-board-busy',
  'The Reviews board with forty requests, to judge its density: 5 queued and 3 running in Review, 3 in Yours, 12 in Author, 6 in Approved and 11 in Done. Reviews flow on, stand-qa bound.',
  'on',
  [
    [...busyAuthor.slice(0, 6), ...busyApproved.slice(0, 3)],
    [...busyAuthor.slice(6), ...busyApproved.slice(3)],
    [
      ...many('queued', 5, (index) => ({
        steps: index % 2 === 1 ? [...rounds(1, [0, 1, 0]), 'again'] : [],
        column: 'agent-review',
      })),
      ...many('running', 3, (index) => ({
        steps: index === 0 ? ['take'] : [...rounds(1, [0, index, 0]), 'again', 'take'],
        column: 'agent-review',
      })),
      ...many('yours', 3, () => ({ steps: TAKEN_OVER, column: 'yours' })),
      ...many('done', 11, (index) => DONE[index % DONE.length] ?? { steps: [], column: 'done' }),
    ],
  ],
);

export const reviewsBoardShadow = boardOf(
  'reviews-board-shadow',
  `The Reviews board with the reviews flow in shadow mode: requests in Review (one a draft), Author, Approved and Done follow GitHub in their shadow columns, and no round starts. Each review by ${REVIEWER} is the operator's own.`,
  'shadow',
  [
    [
      request('draft', 'agent-review', 'New onboarding checklist', [], { draft: true }),
      request('changes-requested', 'author', 'Fix the flaky retry in the upload queue', [
        { own: 'CHANGES_REQUESTED' },
      ]),
      request('head-moved', 'author', 'Split the invoice PDF renderer into layout and output', [
        { own: 'CHANGES_REQUESTED' },
        'push',
      ]),
      request('approved', 'approved', 'Typed errors in the billing client', [{ own: 'APPROVED' }]),
    ],
    [
      request('queued', 'agent-review', 'Cache invalidation for the product list', []),
      request('re-requested', 'agent-review', 'Retry policy for the webhook sender', [
        { own: 'CHANGES_REQUESTED' },
        'again',
      ]),
      ended('merged', 'merged', 'Index for the orders-by-customer query', [
        { own: 'APPROVED' },
        'merge',
      ]),
      ended(
        'merged-before-review',
        'merged_before_review',
        'Hotfix: null total in the order summary',
        ['merge'],
      ),
    ],
  ],
);
