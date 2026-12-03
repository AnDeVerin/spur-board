import { browserOperations } from '@spur-board/contracts/browser';
import type { BoardColumns } from '../src/board/columns-data.ts';
import type { BoardRow } from '../src/board/model.ts';
import { config, daemon, envelope, prLink, row, source, status, turn } from './board-fixtures.ts';

/** Reviews board fixtures: rows of the reviews flow and the states of `review-requests-v1`. */
const REPO = 'ex/repo';
/** When the board of the fixtures is read; ages count to it. */
export const NOW = Date.parse('2026-11-29T12:00:00.000Z');
/** The time `minutes` before `NOW`. */
export const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const pr = (number: number, extra: Record<string, unknown> = {}) => ({
  ...prLink(number),
  title: `Request ${String(number)}`,
  author: 'anna',
  headSha: `${String(number).padStart(7, 'a')}${'0'.repeat(33)}`,
  headBranch: 'feature',
  state: 'open',
  draft: false,
  mergeable: 'mergeable',
  mergeState: 'clean',
  requiredChecks: [],
  checks: [],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [],
  ticketKeys: [],
  updatedAt: ago(60),
  ...extra,
});
const review = (extra: Record<string, unknown> = {}) => ({
  owner: 'agent',
  enteredAt: ago(60),
  round: null,
  due: null,
  waitsSince: null,
  headMoved: false,
  verdict: null,
  ...extra,
});
export const verdict = (state: string, extra: Record<string, unknown> = {}) => ({
  state,
  by: 'agent',
  findings: { p1: 0, p2: 0, p3: 0 },
  boardOnly: false,
  ...extra,
});
/** The operator's own verdict: it has no findings. */
export const own = (state: string) => verdict(state, { by: 'operator', findings: null });

interface Extra {
  pr?: Record<string, unknown>;
  review?: Record<string, unknown>;
  row?: Record<string, unknown>;
}
/** Request `number` in `column`: no round, nothing due, an hour there, unless `extra` says more. */
export const request = (number: number, column: string, extra: Extra = {}) =>
  row(`${REPO}#${String(number)}`, column, {
    ticket: null,
    flow: 'reviews',
    prs: [pr(number, extra.pr)],
    links: { ticket: null, prs: [prLink(number)], sessions: [] },
    review: review(extra.review),
    ...extra.row,
  });
export type RequestRow = ReturnType<typeof request>;

/**
 * The same request in shadow mode: it keeps its real column and is worked in the shadow one. No
 * round runs there, so it has no turn.
 */
export const shadowed = (task: RequestRow): RequestRow => ({
  ...task,
  column: 'agent-review',
  turn: null,
  ...{ shadowColumn: task.column, shadowDiffers: task.column !== 'agent-review' },
});

/** The taken `agent-review` turn of a running round. */
export const roundTurn = (task: string) =>
  turn({
    task,
    column: 'agent-review',
    addressee: 'orchestrator:agent-review',
    taken: { by: 'agent:stand-qa/qa-1', at: ago(5) },
  });

const done = (number: number, doneReason: string) =>
  request(number, 'done', { row: { doneReason } });
const DONE = ['merged', 'closed', 'request_withdrawn', 'skipped', 'merged_before_review'].map(
  (reason, index) => done(80 + index, reason),
);

const QUEUED = request(12, 'agent-review', { review: { due: 'request', enteredAt: ago(5) } });
const RUNNING = request(13, 'agent-review', { row: { turn: roundTurn(`${REPO}#13`) } });
const DRAFT = request(14, 'agent-review', {
  pr: { draft: true },
  review: { due: 'request', enteredAt: ago(3000) },
});
const YOURS = request(19, 'yours', { review: { owner: 'operator', round: 2 } });
const CHANGES = request(20, 'author', {
  review: {
    round: 2,
    verdict: verdict('changes_requested', { findings: { p1: 1, p2: 1, p3: 4 } }),
  },
});
const APPROVED = request(30, 'approved', {
  review: { round: 1, verdict: verdict('approved', { findings: { p1: 0, p2: 0, p3: 3 } }) },
});
const DEFAULT = [QUEUED, RUNNING, DRAFT, YOURS, CHANGES, APPROVED, ...DONE.slice(0, 2)];

const BUSY = (
  [
    ['agent-review', 5],
    ['agent-review', 3],
    ['yours', 3],
    ['author', 12],
    ['approved', 6],
    ['done', 11],
  ] as const
).flatMap(([column, count], group) =>
  Array.from({ length: count }, (_, index) =>
    request(100 * (group + 1) + index, column, {
      pr: { draft: group === 1 },
      review: {
        owner: column === 'yours' ? 'operator' : 'agent',
        due: column === 'agent-review' ? 'request' : null,
        enteredAt: ago(10 * index + 1),
      },
      ...(column === 'done' ? { row: { doneReason: 'merged' } } : {}),
    }),
  ),
);

export interface ReviewsState {
  rows: RequestRow[];
  /** The figures as a person counts them: waiting for us, waiting for the author. */
  figures: readonly [us: number, author: number];
  mode?: 'on' | 'shadow';
  sources?: unknown[];
  /** Text one card of the state shows, after the key of its request. */
  shows?: readonly [number: number, text: string];
}

/** The eleven states the issue lists, by the prototype's names. */
export const STATES: Record<string, ReviewsState> = {
  default: { rows: DEFAULT, figures: [3, 1], shows: [20, 'changes requested · 1 P1 · 1 P2'] },
  empty: { rows: [], figures: [0, 0] },
  busy: { rows: BUSY, figures: [8, 12] },
  'source-blind': {
    rows: DEFAULT,
    figures: [3, 1],
    sources: [source(`github:a:${REPO}`, { blindReason: 'auth' })],
  },
  'flow-shadow': { rows: DEFAULT.map(shadowed), figures: [3, 1], mode: 'shadow' },
  'done-reasons': { rows: DONE, figures: [0, 0], shows: [83, 'skipped: trivial change'] },
  'draft-after-round': {
    rows: [
      QUEUED,
      request(31, 'author', {
        pr: { draft: true },
        review: { round: 1, verdict: verdict('changes_requested') },
      }),
    ],
    figures: [1, 0],
    shows: [31, 'draft'],
  },
  'approved-head-moved': {
    rows: [
      CHANGES,
      request(32, 'agent-review', {
        review: { round: 1, due: 'new_commit', headMoved: true, verdict: verdict('approved') },
      }),
    ],
    figures: [1, 1],
    shows: [32, 'new commit after approval'],
  },
  'waiting-long': {
    rows: [request(33, 'agent-review', { review: { due: 'request', waitsSince: ago(45) } })],
    figures: [1, 0],
    shows: [33, 'waits 45m'],
  },
  'yours-changes-requested': {
    rows: [
      YOURS,
      request(34, 'author', {
        review: { owner: 'operator', round: 2, verdict: own('changes_requested') },
      }),
    ],
    figures: [1, 1],
    shows: [34, 'yours'],
  },
  'yours-approved': {
    rows: [
      request(35, 'approved', {
        review: { owner: 'operator', round: 2, verdict: own('approved') },
      }),
    ],
    figures: [0, 0],
    shows: [35, 'yours'],
  },
};

const described = (
  id: string,
  name: string,
  kind: 'orchestrator' | 'operator' | 'none',
  extra: { project?: string | null; text?: string } = {},
) => ({
  id,
  name,
  executor: { kind, project: null, text: `${name}: the whole sentence.`, ...extra },
  conditions: [],
  draftsLast: id === 'agent-review',
});
/** The reviews columns in flow order; `orchestrator` is the Spur project bound to Review. */
export const reviewsColumns = (orchestrator: string | null = 'stand-qa') => [
  described('agent-review', 'Review', 'orchestrator', { project: orchestrator }),
  described('yours', 'Yours', 'operator'),
  described('author', 'Author', 'none'),
  described('approved', 'Approved', 'none'),
  described('done', 'Done', 'none'),
];
/** `columns.describe` of project `a` with the reviews flow. */
export const describeAnswer = (columns: unknown[] = reviewsColumns()) => ({
  projects: [
    {
      id: 'a',
      dispatcher: { mode: 'on' },
      checksGate: 'dev',
      reposWithoutCi: [],
      resolvedThreadsFrom: null,
      completion: { to: 'done', text: 'Merged.' },
      columns: [],
      flows: [{ id: 'reviews', mode: 'on', operatorOrder: false, columns }],
    },
  ],
});

/** Rows and columns as the screen reads them. */
export const parsedRows = (rows: readonly RequestRow[]): BoardRow[] =>
  browserOperations['status.get'].output.parse(status([...rows])).tasks;
export const parsedColumns = (columns?: unknown[]): BoardColumns =>
  browserOperations['columns.describe'].output.parse(describeAnswer(columns));

/** A fake daemon whose project `a` has both flows and the rows of `state`. */
export function reviewsDaemon({ rows, sources = [], mode = 'on' }: ReviewsState) {
  const d = daemon();
  d.routes['config.get'] = () =>
    Promise.resolve(
      envelope({
        ...config,
        projects: config.projects.map((project) =>
          project.id === 'a'
            ? {
                ...project,
                flows: [
                  { id: 'dev', mode: 'on' },
                  { id: 'reviews', mode },
                ],
              }
            : project,
        ),
      }),
    );
  d.routes['status.get'] = () => Promise.resolve(envelope(status(rows, sources)));
  d.routes['columns.describe'] = () => Promise.resolve(envelope(describeAnswer()));
  return d;
}
