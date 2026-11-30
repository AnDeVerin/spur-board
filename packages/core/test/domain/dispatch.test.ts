import {
  CHECKS_GATE_COLUMNS,
  COLUMN_IDS,
  isTodoGroupColumn,
  TODO_GROUP_COLUMN_IDS,
  type CheckGateColumn,
  type ColumnId,
  type GateReason,
} from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  dispatch,
  dispatchHolds,
  mirrorPlacement,
  nextColumn,
  returnCauses,
  turnReason,
} from '../../src/domain/dispatch.ts';
import type { TaskGateFacts } from '../../src/domain/gates.ts';

type Input = Parameters<typeof dispatch>[0];
type Result = ReturnType<typeof dispatch>;
type Turn = NonNullable<Result['turn']>;
type Move = Result['moves'][number];
type Board = Input['project']['columns'];
type Mark = TaskGateFacts['marks'][number];
type Pr = NonNullable<TaskGateFacts['pr']>;

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const submit = (column: ColumnId, headSha = A): Mark => ({ kind: 'submit', column, headSha });
const mark = (column: 'review' | 'product-review', headSha = A): Mark => ({
  kind: 'mark',
  column,
  headSha,
});

const greenPr: Pr = {
  repo: 'o/r',
  state: 'open',
  draft: false,
  mergeable: 'mergeable',
  headSha: A,
  requiredChecks: [{ name: 'ci', state: 'success', completedAt: null }],
  checks: [{ name: 'ci', state: 'success', completedAt: null }],
};
const red: Partial<Pr> = { requiredChecks: [{ name: 'ci', state: 'failure', completedAt: null }] };
const pending: Partial<Pr> = {
  requiredChecks: [{ name: 'ci', state: 'pending', completedAt: null }],
};

const ORCHESTRATORS: Partial<Record<ColumnId, string>> = {
  review: 'rev',
  'product-review': 'coord',
  'ready-to-merge': 'operator',
};
/** Every column enabled; review, product review and ready to merge have executors. */
const ALL: Board = COLUMN_IDS.map((id) => ({
  id,
  enabled: true,
  orchestrator: ORCHESTRATORS[id] ?? 'none',
}));
const disable = (board: Board, ...ids: ColumnId[]): Board =>
  board.map((c) => (ids.includes(c.id) ? { ...c, enabled: false } : c));
const orchestrate = (board: Board, id: ColumnId, orchestrator: string): Board =>
  board.map((c) => (c.id === id ? { ...c, orchestrator } : c));
/** The sb-like board: no Triage, Ready for Dev, External Review or QA. */
const SB = disable(ALL, 'triage', 'ready-for-dev', 'external-review', 'qa');

type Changes = Partial<Omit<Input, 'facts' | 'project' | 'turn'>> & {
  pr?: Partial<Pr> | null;
  facts?: Partial<Omit<TaskGateFacts, 'pr'>>;
  board?: Board;
  checksGate?: CheckGateColumn;
  turn?: Partial<Input['turn']>;
};

/** A task in Dev on the sb board with a green open PR on A, a Dev submit and a live worker. */
function input(changes: Changes = {}): Input {
  const { pr, facts, board, checksGate, turn, ...rest } = changes;
  return {
    column: 'dev',
    project: { columns: board ?? SB, reposWithoutCi: [], checksGate: checksGate ?? 'dev' },
    facts: {
      pr: pr === null ? null : { ...greenPr, ...pr },
      externalReviewApproved: false,
      commentHistory: 'complete',
      unhandledExternalComments: 0,
      unresolvedThreads: 0,
      marks: [submit('dev')],
      ...facts,
    },
    reopened: false,
    ticketDone: false,
    hasOpenLinkedPr: true,
    allGithubReposReady: true,
    spurReady: true,
    openPr: true,
    githubBlind: false,
    spurBlind: false,
    liveWorker: true,
    cycleHeld: false,
    submitPending: false,
    submitFailed: false,
    turn: { visit: 'none', open: false, operatorUntaken: false, headMoved: false, ...turn },
    ...rest,
  };
}

const right = (from: ColumnId, to: ColumnId): Move => ({ from, to, reason: 'gate_passed' });
const left = (from: ColumnId, to: ColumnId, ...gate: GateReason[]): Move => ({
  from,
  to,
  reason: 'gate_broken',
  gate,
});
const merged = (from: ColumnId): Move => ({ from, to: 'done', reason: 'merged' });
const reopened: Move = { from: 'done', to: 'todo', reason: 'ticket_reopened' };
const turn = (kind: Turn['kind'], column: ColumnId, ...reasons: GateReason[]): Turn => ({
  column,
  reasons,
  kind,
});
const wrapUp = turn('wrap_up', 'done');
const nothing: Result = { moves: [], turn: null };
/** External Review under `approvalRule: github-rules`. */
const ruled = (board: Board): Board =>
  board.map((c) => (c.id === 'external-review' ? { ...c, approvalRule: 'github-rules' } : c));
/** Approved past Product Review, with GitHub blocking the merge on one unresolved thread. */
const blockedOnThreads = () => ({
  marks: [submit('dev'), mark('review'), mark('product-review')],
  externalReviewApproved: true,
  unresolvedThreads: 1,
  reviewRule: { approved: true, changesRequested: false, decision: 'unresolved_threads' as const },
});

const cases: [string, Changes, Result][] = [
  [
    'retains worker QA through a left cascade but requires Dev submission',
    {
      column: 'ready-to-merge',
      board: ALL,
      facts: { marks: [submit('qa'), mark('review'), mark('product-review')] },
      pr: red,
    },
    {
      moves: [left('ready-to-merge', 'dev', 'checks_red', 'no_submit_on_head')],
      turn: turn('entry', 'dev', 'checks_red', 'no_submit_on_head'),
    },
  ],
  [
    'moves right when the gate holds',
    {},
    { moves: [right('dev', 'review')], turn: turn('entry', 'review', 'no_review_on_head') },
  ],
  [
    'stops before Done without a merge',
    {
      column: 'product-review',
      board: disable(SB, 'ready-to-merge'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
    },
    nothing,
  ],
  [
    'holds To Do without work',
    { column: 'todo', pr: null, facts: { marks: [] }, openPr: false, liveWorker: false },
    nothing,
  ],
  [
    'leaves To Do on an open PR',
    { column: 'todo', facts: { marks: [] }, liveWorker: false },
    { moves: [right('todo', 'dev')], turn: turn('entry', 'dev', 'no_submit_on_head') },
  ],
  [
    'leaves To Do on a live worker while Spur reports',
    { column: 'todo', pr: null, facts: { marks: [] }, openPr: false },
    { moves: [right('todo', 'dev')], turn: turn('entry', 'dev', 'no_pr') },
  ],
  [
    'holds To Do on a live worker while Spur is blind',
    { column: 'todo', pr: null, facts: { marks: [] }, openPr: false, spurBlind: true },
    nothing,
  ],
  [
    'holds Triage without work',
    {
      column: 'triage',
      board: ALL,
      pr: null,
      facts: { marks: [] },
      openPr: false,
      liveWorker: false,
    },
    nothing,
  ],
  [
    'leaves Triage for Dev in one move on an open PR',
    { column: 'triage', board: ALL, facts: { marks: [] }, liveWorker: false },
    { moves: [right('triage', 'dev')], turn: turn('entry', 'dev', 'no_submit_on_head') },
  ],
  [
    'a reopen that hid the PR goes from Triage to To Do',
    {
      column: 'triage',
      board: ALL,
      reopened: true,
      pr: null,
      facts: { marks: [] },
      openPr: false,
    },
    { moves: [{ from: 'triage', to: 'todo', reason: 'ticket_reopened' }], turn: null },
  ],
  [
    'holds a reopened task in To Do with a live worker',
    { column: 'todo', reopened: true, pr: null, facts: { marks: [] }, openPr: false },
    nothing,
  ],
  [
    'leaves a reopened To Do on an open PR above the floor',
    { column: 'todo', reopened: true, pr: { headSha: B } },
    { moves: [right('todo', 'dev')], turn: turn('entry', 'dev', 'no_submit_on_head') },
  ],
  ['entry turn', { pr: red }, { moves: [], turn: turn('entry', 'dev', 'checks_red') }],
  [
    're-entry passes on a mark',
    { facts: { marks: [submit('dev'), mark('review')] } },
    {
      moves: [right('dev', 'review'), right('review', 'product-review')],
      turn: turn('entry', 'product-review', 'no_review_on_head'),
    },
  ],
  [
    'waits for an open turn',
    { column: 'review', pr: red, turn: { visit: 'unclosed', open: true } },
    nothing,
  ],
  [
    'a new head lifts the wait for a taken Review turn',
    {
      column: 'review',
      pr: { headSha: B },
      facts: { marks: [submit('dev'), mark('review')] },
      turn: { visit: 'unclosed', open: true, headMoved: true },
    },
    {
      moves: [left('review', 'dev', 'no_submit_on_head')],
      turn: turn('entry', 'dev', 'no_submit_on_head'),
    },
  ],
  [
    'a new head lifts the wait for a taken Ready to Merge turn',
    {
      column: 'ready-to-merge',
      pr: { headSha: B },
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      turn: { visit: 'unclosed', open: true, headMoved: true },
    },
    {
      moves: [left('ready-to-merge', 'dev', 'no_submit_on_head')],
      turn: turn('entry', 'dev', 'no_submit_on_head'),
    },
  ],
  [
    'red CI on a new head lifts the wait for a taken Product Review turn',
    {
      column: 'product-review',
      pr: { headSha: B, ...red },
      facts: { marks: [submit('dev'), mark('review')] },
      turn: { visit: 'unclosed', open: true, headMoved: true },
    },
    {
      moves: [left('product-review', 'dev', 'checks_red', 'no_submit_on_head')],
      turn: turn('entry', 'dev', 'checks_red', 'no_submit_on_head'),
    },
  ],
  [
    'a taken Dev turn survives a new head',
    { pr: { headSha: B }, turn: { visit: 'unclosed', open: true, headMoved: true } },
    nothing,
  ],
  [
    'moves past an unacked turn',
    { column: 'review', pr: red, turn: { visit: 'unclosed', open: false } },
    {
      moves: [left('review', 'dev', 'checks_red')],
      turn: turn('entry', 'dev', 'checks_red', 'no_submit_on_head'),
    },
  ],
  ['holds on hold-only reasons', { column: 'review', pr: pending }, nothing],
  [
    'holds on every hold-only reason',
    { column: 'review', pr: { mergeable: 'unknown' }, facts: { commentHistory: 'incomplete' } },
    nothing,
  ],
  [
    'new turn after submit',
    { pr: red, turn: { visit: 'submitted' } },
    { moves: [], turn: turn('after_submit', 'dev', 'checks_red'), voids: 'dev' },
  ],
  [
    'an after-submit turn handing over an external comment voids the Dev submit',
    { facts: { unhandledExternalComments: 1 }, turn: { visit: 'submitted' } },
    { moves: [], turn: turn('after_submit', 'dev', 'external_comments'), voids: 'dev' },
  ],
  [
    'an entry turn handing over an external comment voids the Dev submit',
    { facts: { unhandledExternalComments: 1 } },
    { moves: [], turn: turn('entry', 'dev', 'external_comments'), voids: 'dev' },
  ],
  [
    'an entry turn handing over nothing from an incomplete history keeps the Dev submit',
    { facts: { unhandledExternalComments: 1, commentHistory: 'incomplete' } },
    {
      moves: [],
      turn: turn('entry', 'dev', 'external_comments', 'comment_history_incomplete'),
    },
  ],
  [
    'a reroute handing over an external comment voids the Dev submit',
    {
      facts: { unhandledExternalComments: 1 },
      turn: { visit: 'unclosed', operatorUntaken: true },
    },
    { moves: [], turn: turn('reroute', 'dev', 'external_comments'), voids: 'dev' },
  ],
  [
    'with the Dev submit voided, the after-submit turn holds Dev until its own submit',
    { facts: { marks: [] }, turn: { visit: 'unclosed' } },
    nothing,
  ],
  [
    'no new turn after submit on hold-only reasons',
    { pr: pending, turn: { visit: 'submitted' } },
    nothing,
  ],
  [
    'no new turn while the visit turn is unclosed',
    { pr: red, turn: { visit: 'unclosed', open: true } },
    nothing,
  ],
  ...(['todo', 'dev', 'review', 'ready-to-merge'] as const).map(
    (column): [string, Changes, Result] => [
      `merge from ${column}`,
      { column, pr: { state: 'merged' } },
      { moves: [merged(column)], turn: wrapUp },
    ],
  ),
  [
    'merge from Dev with an open turn',
    { pr: { state: 'merged' }, turn: { visit: 'unclosed', open: true } },
    { moves: [merged('dev')], turn: wrapUp },
  ],
  [
    'reopen',
    { column: 'done', reopened: true, pr: null, facts: { marks: [] }, openPr: false },
    { moves: [reopened], turn: null },
  ],
  [
    'a reopen that hid the PR merged before it goes from Dev to To Do',
    { reopened: true, pr: null, openPr: false, turn: { visit: 'unclosed', open: true } },
    { moves: [{ from: 'dev', to: 'todo', reason: 'ticket_reopened' }], turn: null },
  ],
  [
    'a reopened task drops its stale Dev submit and stops at Dev on the same head',
    { column: 'done', reopened: true },
    {
      moves: [reopened, right('todo', 'dev')],
      turn: turn('entry', 'dev', 'no_submit_on_head'),
    },
  ],
  [
    'a reopened task with its new PR merged stays in Done',
    { column: 'done', reopened: true, pr: { state: 'merged' }, turn: { visit: 'submitted' } },
    nothing,
  ],
  [
    'wrap-up for a live worker in Done',
    { column: 'done', pr: { state: 'merged' } },
    { moves: [], turn: wrapUp },
  ],
  [
    'wrap-up for a Done orchestrator',
    {
      column: 'done',
      pr: { state: 'merged' },
      liveWorker: false,
      board: orchestrate(SB, 'done', 'closer'),
    },
    { moves: [], turn: wrapUp },
  ],
  [
    'no wrap-up without a live worker',
    { column: 'done', pr: { state: 'merged' }, liveWorker: false },
    nothing,
  ],
  [
    'no wrap-up while Spur is blind',
    { column: 'done', pr: { state: 'merged' }, spurBlind: true },
    nothing,
  ],
  [
    'no wrap-up for an operator Done',
    { column: 'done', pr: { state: 'merged' }, board: orchestrate(SB, 'done', 'operator') },
    nothing,
  ],
  [
    'no second wrap-up after a submit',
    { column: 'done', pr: { state: 'merged' }, turn: { visit: 'submitted' } },
    nothing,
  ],
  ['GitHub blind', { column: 'review', pr: { state: 'merged' }, githubBlind: true }, nothing],
  ['GitHub blind on a broken gate', { column: 'review', pr: red, githubBlind: true }, nothing],
  ['Spur defer', { pr: red, spurBlind: true }, nothing],
  [
    'Spur blind keeps an orchestrator turn',
    { column: 'review', spurBlind: true },
    { moves: [], turn: turn('entry', 'review', 'no_review_on_head') },
  ],
  [
    'Spur blind keeps an operator turn',
    {
      column: 'ready-to-merge',
      spurBlind: true,
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
    },
    { moves: [], turn: turn('entry', 'ready-to-merge', 'not_merged') },
  ],
  [
    'reroute',
    { facts: { marks: [] }, turn: { visit: 'unclosed', operatorUntaken: true } },
    { moves: [], turn: turn('reroute', 'dev', 'no_submit_on_head') },
  ],
  [
    'no reroute without a live worker',
    { facts: { marks: [] }, liveWorker: false, turn: { visit: 'unclosed', operatorUntaken: true } },
    nothing,
  ],
  [
    'no reroute while Spur is blind',
    { facts: { marks: [] }, spurBlind: true, turn: { visit: 'unclosed', operatorUntaken: true } },
    nothing,
  ],
  [
    'no reroute of an operator column',
    {
      column: 'ready-to-merge',
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      turn: { visit: 'unclosed', operatorUntaken: true },
    },
    nothing,
  ],
  [
    'no reroute of an unbound Review',
    {
      column: 'review',
      board: orchestrate(SB, 'review', 'none'),
      turn: { visit: 'unclosed', operatorUntaken: true },
    },
    nothing,
  ],
  [
    'no turn after a submit to an operator Ready to Merge while only the merge is missing',
    {
      column: 'ready-to-merge',
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      turn: { visit: 'submitted' },
    },
    nothing,
  ],
  [
    'no turn after a submit to an unbound Ready to Merge while only the merge is missing',
    {
      column: 'ready-to-merge',
      board: orchestrate(SB, 'ready-to-merge', 'none'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      turn: { visit: 'submitted' },
    },
    nothing,
  ],
  [
    'after_submit for a failed submit to an operator Ready to Merge while only the merge is missing',
    {
      column: 'ready-to-merge',
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      submitFailed: true,
      turn: { visit: 'submitted' },
    },
    {
      moves: [],
      turn: turn('after_submit', 'ready-to-merge', 'not_merged'),
      voids: 'ready-to-merge',
    },
  ],
  [
    'after_submit for a failed submit to an unbound Ready to Merge while only the merge is missing',
    {
      column: 'ready-to-merge',
      board: orchestrate(SB, 'ready-to-merge', 'none'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      submitFailed: true,
      turn: { visit: 'submitted' },
    },
    {
      moves: [],
      turn: turn('after_submit', 'ready-to-merge', 'not_merged'),
      voids: 'ready-to-merge',
    },
  ],
  [
    'after_submit for an orchestrator Ready to Merge while only the merge is missing',
    {
      column: 'ready-to-merge',
      board: orchestrate(SB, 'ready-to-merge', 'closer'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
      turn: { visit: 'submitted' },
    },
    {
      moves: [],
      turn: turn('after_submit', 'ready-to-merge', 'not_merged'),
      voids: 'ready-to-merge',
    },
  ],
  [
    'External Review holds',
    {
      column: 'external-review',
      board: disable(ALL, 'ready-for-dev', 'qa'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
    },
    nothing,
  ],
  [
    'External Review passes on an external approval',
    {
      column: 'external-review',
      board: disable(ALL, 'ready-for-dev', 'qa'),
      facts: {
        marks: [submit('dev'), mark('review'), mark('product-review')],
        externalReviewApproved: true,
      },
    },
    {
      moves: [right('external-review', 'ready-to-merge')],
      turn: turn('entry', 'ready-to-merge', 'not_merged'),
    },
  ],
  [
    'External Review with an executor gets a turn',
    {
      column: 'external-review',
      board: orchestrate(disable(ALL, 'ready-for-dev', 'qa'), 'external-review', 'ext'),
      facts: { marks: [submit('dev'), mark('review'), mark('product-review')] },
    },
    { moves: [], turn: turn('entry', 'external-review', 'not_approved') },
  ],
  [
    'PR closed opens no turn',
    { column: 'review', pr: { state: 'closed' } },
    { moves: [left('review', 'dev', 'pr_closed')], turn: null },
  ],
  ['cycle hold opens no turn', { pr: red, cycleHeld: true }, nothing],
  [
    'submit pending holds every move and turn',
    { pr: red, facts: { marks: [] }, submitPending: true, turn: { visit: 'submitted' } },
    nothing,
  ],
  ['submit pending holds a right move', { submitPending: true }, nothing],
  ['submit pending holds merge', { pr: { state: 'merged' }, submitPending: true }, nothing],
  [
    'submit pending while GitHub is blind does nothing',
    { submitPending: true, githubBlind: true, turn: { visit: 'submitted' } },
    nothing,
  ],
  [
    'failed submit on a closed PR opens after_submit',
    {
      pr: { state: 'closed' },
      facts: { marks: [] },
      submitFailed: true,
      turn: { visit: 'submitted' },
    },
    { moves: [], turn: turn('after_submit', 'dev', 'pr_closed'), voids: 'dev' },
  ],
  [
    'failed Review submit on a closed PR moves to Dev and opens its entry turn',
    {
      column: 'review',
      pr: { state: 'closed' },
      facts: { marks: [submit('dev')] },
      submitFailed: true,
      turn: { visit: 'submitted' },
    },
    { moves: [left('review', 'dev', 'pr_closed')], turn: turn('entry', 'dev', 'pr_closed') },
  ],
  [
    'failed submit carried to a Dev visit with no turn opens its entry turn on a closed PR',
    {
      pr: { state: 'closed' },
      facts: { marks: [] },
      submitFailed: true,
      turn: { visit: 'none' },
    },
    { moves: [], turn: turn('entry', 'dev', 'pr_closed') },
  ],
  [
    'failed submit beside an unclosed turn opens nothing on a closed PR',
    {
      pr: { state: 'closed' },
      facts: { marks: [] },
      submitFailed: true,
      turn: { visit: 'unclosed' },
    },
    nothing,
  ],
  [
    'closed PR without a failed submit opens no turn',
    { pr: { state: 'closed' }, facts: { marks: [] }, turn: { visit: 'submitted' } },
    nothing,
  ],
  [
    'failed submit on a closed PR under a cycle hold opens nothing',
    {
      pr: { state: 'closed' },
      facts: { marks: [] },
      submitFailed: true,
      cycleHeld: true,
      turn: { visit: 'submitted' },
    },
    nothing,
  ],
  ['cycle hold makes no right move', { cycleHeld: true }, nothing],
  ['cycle hold makes no left move', { column: 'review', pr: red, cycleHeld: true }, nothing],
  [
    'cycle hold keeps merge, with no wrap-up',
    { column: 'dev', pr: { state: 'merged' }, cycleHeld: true },
    { moves: [merged('dev')], turn: null },
  ],
  [
    'cycle hold keeps reopen',
    { column: 'done', reopened: true, pr: { headSha: B }, facts: { marks: [] }, cycleHeld: true },
    { moves: [reopened], turn: null },
  ],
  [
    'drops submits on a left move and keeps marks',
    {
      column: 'product-review',
      pr: { mergeable: 'conflicting' },
      facts: { marks: [submit('dev'), mark('review'), submit('product-review')] },
    },
    {
      moves: [left('product-review', 'dev', 'conflict')],
      turn: turn('entry', 'dev', 'conflict', 'no_submit_on_head'),
    },
  ],
  [
    // A left move drops the submits, so the longest cascade starts in To Do, not after a reopen.
    'step bound: the longest cascade runs to its end',
    {
      column: 'todo',
      board: ALL,
      pr: { headSha: B },
      facts: {
        marks: [submit('dev', B), mark('review', B), mark('product-review', B), submit('qa', B)],
        externalReviewApproved: true,
      },
    },
    {
      moves: [
        right('todo', 'dev'),
        right('dev', 'review'),
        right('review', 'product-review'),
        right('product-review', 'external-review'),
        right('external-review', 'qa'),
        right('qa', 'ready-to-merge'),
      ],
      turn: turn('entry', 'ready-to-merge', 'not_merged'),
    },
  ],
  [
    'review ignores unresolved threads left of Ready to Merge',
    { facts: { unresolvedThreads: 1 } },
    { moves: [right('dev', 'review')], turn: turn('entry', 'review', 'no_review_on_head') },
  ],
  [
    'returns from Ready to Merge on an unresolved thread, counted as a submit bounce',
    {
      facts: {
        marks: [submit('dev'), mark('review'), mark('product-review')],
        unresolvedThreads: 1,
      },
    },
    {
      moves: [
        right('dev', 'review'),
        right('review', 'product-review'),
        right('product-review', 'ready-to-merge'),
        left('ready-to-merge', 'dev', 'unresolved_threads'),
      ],
      turn: turn('entry', 'dev', 'unresolved_threads', 'no_submit_on_head'),
    },
  ],
  [
    'an approval with inline notes passes External Review and returns from Ready to Merge',
    {
      column: 'external-review',
      board: disable(ALL, 'ready-for-dev', 'qa'),
      facts: {
        marks: [submit('dev'), mark('review'), mark('product-review')],
        externalReviewApproved: true,
        unresolvedThreads: 2,
      },
    },
    {
      moves: [
        right('external-review', 'ready-to-merge'),
        left('ready-to-merge', 'dev', 'unresolved_threads'),
      ],
      turn: turn('entry', 'dev', 'unresolved_threads', 'no_submit_on_head'),
    },
  ],
  [
    'GitHub blocking on unresolved threads returns External Review to Dev under github-rules',
    {
      column: 'external-review',
      board: ruled(disable(ALL, 'ready-for-dev', 'qa', 'ready-to-merge')),
      facts: blockedOnThreads(),
    },
    {
      moves: [left('external-review', 'dev', 'unresolved_threads')],
      turn: turn('entry', 'dev', 'unresolved_threads', 'no_submit_on_head'),
    },
  ],
  [
    'GitHub blocking with every thread resolved holds External Review under github-rules',
    {
      column: 'external-review',
      board: ruled(disable(ALL, 'ready-for-dev', 'qa', 'ready-to-merge')),
      facts: {
        ...blockedOnThreads(),
        unresolvedThreads: 0,
        reviewRule: { approved: true, changesRequested: false, decision: 'blocked' },
      },
    },
    nothing,
  ],
  [
    'a taken QA turn holds a github-rules unresolved-thread return',
    {
      column: 'qa',
      board: ruled(disable(ALL, 'ready-for-dev')),
      facts: blockedOnThreads(),
      turn: { visit: 'unclosed', open: true },
    },
    nothing,
  ],
  [
    'GitHub blocking on unresolved threads returns QA to Dev under github-rules',
    {
      column: 'qa',
      board: ruled(disable(ALL, 'ready-for-dev')),
      facts: blockedOnThreads(),
    },
    {
      moves: [left('qa', 'dev', 'unresolved_threads')],
      turn: turn('entry', 'dev', 'unresolved_threads', 'no_submit_on_head'),
    },
  ],
  [
    'a taken Ready to Merge turn holds an unresolved-thread return',
    {
      column: 'ready-to-merge',
      facts: {
        marks: [submit('dev'), mark('review'), mark('product-review')],
        unresolvedThreads: 1,
      },
      turn: { visit: 'unclosed', open: true },
    },
    nothing,
  ],
  [
    'a first Dev turn names unresolved threads on a project requiring them',
    { facts: { marks: [], unresolvedThreads: 1 } },
    { moves: [], turn: turn('entry', 'dev', 'unresolved_threads', 'no_submit_on_head') },
  ],
  [
    'a Dev turn ignores unresolved threads when no column requires them',
    { board: disable(SB, 'ready-to-merge'), facts: { marks: [], unresolvedThreads: 1 } },
    { moves: [], turn: turn('entry', 'dev', 'no_submit_on_head') },
  ],
  [
    'a Dev turn on a closed PR does not name unresolved threads',
    { pr: { state: 'closed' }, submitFailed: true, facts: { unresolvedThreads: 1 } },
    { moves: [], turn: turn('entry', 'dev', 'pr_closed') },
  ],
];

describe('dispatch', () => {
  const idle = {
    ticketDone: true,
    hasOpenLinkedPr: false,
    liveWorker: false,
    openPr: false,
    pr: null,
    facts: { marks: [] },
  } as const;

  it.each([
    ['review', 'no_review_on_head'],
    ['product-review', 'no_review_on_head'],
    ['qa', 'no_submit_on_head'],
    ['ready-to-merge', 'not_merged'],
  ] as const)('Spur blind keeps an unbound %s turn', (column, reason) => {
    const devAt = COLUMN_IDS.indexOf('dev');
    const board = ALL.map((c) => ({
      ...c,
      orchestrator: 'none',
      enabled: COLUMN_IDS.indexOf(c.id) <= devAt || c.id === column || c.id === 'done',
    }));
    expect(dispatch(input({ column, board, spurBlind: true }))).toEqual({
      moves: [],
      turn: turn('entry', column, reason),
    });
  });

  it.each(['todo', 'dev'] as const)('finishes an idle done ticket from %s', (column) => {
    const given = input({ ...idle, column });
    expect(dispatch(given)).toEqual({
      moves: [{ from: column, to: 'done', reason: 'ticket_done_no_pr' }],
      turn: null,
    });
    expect(dispatchHolds(given)).toEqual([]);
  });

  it.each<Changes>([
    { ticketDone: false },
    { hasOpenLinkedPr: true },
    { liveWorker: true },
    { spurBlind: true },
    { githubBlind: true },
    { allGithubReposReady: false },
    { spurReady: false },
    { submitPending: true },
  ])('does not finish while guarded: %j', (guard) => {
    expect(
      dispatch(input({ ...idle, column: 'todo', ...guard })).moves.map(({ to }) => to),
    ).not.toContain('done');
  });

  it('preserves merge precedence without all repositories ready', () => {
    const given = input({
      ...idle,
      pr: { state: 'merged' },
      allGithubReposReady: false,
      spurReady: false,
    });
    expect(dispatch(given)).toEqual({ moves: [merged('dev')], turn: null });
    expect(dispatchHolds(given)).not.toContain('github_blind');
    expect(dispatchHolds(given)).not.toContain('spur_blind');
  });

  it('keeps Done on a stale reopen and opens the configured orchestrator wrap-up', () => {
    expect(
      dispatch(input({ ...idle, reopened: true, board: orchestrate(SB, 'done', 'closer') })),
    ).toEqual({ moves: [{ from: 'dev', to: 'done', reason: 'ticket_done_no_pr' }], turn: wrapUp });
  });

  it('keeps the existing reopen and work-start rules when live work prevents completion', () => {
    expect(dispatch(input({ ...idle, reopened: true, liveWorker: true }))).toEqual({
      moves: [{ from: 'dev', to: 'todo', reason: 'ticket_reopened' }],
      turn: null,
    });
  });

  it('explains all-repository blindness without duplicate holds', () => {
    expect(dispatchHolds(input({ ...idle, allGithubReposReady: false }))).toEqual(['github_blind']);
    expect(
      dispatchHolds(input({ ...idle, allGithubReposReady: false, githubBlind: true })),
    ).toEqual(['github_blind']);
    expect(dispatchHolds(input({ ...idle, column: 'done', allGithubReposReady: false }))).toEqual(
      [],
    );
  });

  it('explains every stale absence source without duplicates or Done eligibility holds', () => {
    expect(dispatchHolds(input({ ...idle, allGithubReposReady: false, spurReady: false }))).toEqual(
      ['github_blind', 'spur_blind'],
    );
    expect(dispatchHolds(input({ ...idle, spurBlind: true, spurReady: false }))).toEqual([
      'spur_blind',
    ]);
    expect(
      dispatchHolds(
        input({ ...idle, column: 'done', allGithubReposReady: false, spurReady: false }),
      ),
    ).toEqual([]);
  });

  it.each(cases)('%s', (_name, changes, expected) => {
    expect(dispatch(input(changes))).toEqual(expected);
  });

  it('never moves a task between Todo-group columns', () => {
    const boards: [string, Board][] = [
      ['triage and ready-for-dev', ALL],
      ['triage only', disable(ALL, 'ready-for-dev')],
      ['ready-for-dev only', disable(ALL, 'triage')],
      ['neither', SB],
    ];
    const starts: [string, Changes][] = [
      ['an open PR', { facts: { marks: [] }, liveWorker: false }],
      ['a live worker', { pr: null, facts: { marks: [] }, openPr: false }],
      ['no work', { pr: null, facts: { marks: [] }, openPr: false, liveWorker: false }],
    ];
    for (const [boardName, board] of boards) {
      for (const column of TODO_GROUP_COLUMN_IDS) {
        for (const [start, changes] of starts) {
          const label = `${column} on ${boardName}, ${start}`;
          const { moves, turn: opened } = dispatch(input({ ...changes, column, board }));
          if (start === 'no work') {
            expect({ moves, opened }, label).toEqual({ moves: [], opened: null });
            continue;
          }
          expect(moves[0], label).toEqual(right(column, 'dev'));
          expect(
            moves.filter((move) => isTodoGroupColumn(move.from) && isTodoGroupColumn(move.to)),
            label,
          ).toEqual([]);
        }
      }
    }
  });

  it('ordinary gate progression never moves right into Done', () => {
    for (const column of COLUMN_IDS.filter((id) => id !== 'done')) {
      const { moves } = dispatch(
        input({
          column,
          board: ALL,
          facts: {
            marks: [submit('dev'), mark('review'), mark('product-review'), submit('qa')],
            externalReviewApproved: true,
          },
        }),
      );
      expect(moves.filter((move) => move.to === 'done')).toEqual([]);
    }
  });
});

describe('dispatch with a checksGate', () => {
  const passed = {
    marks: [submit('dev'), mark('review'), mark('product-review'), submit('qa')],
    externalReviewApproved: true,
  };
  const board = orchestrate(ALL, 'external-review', 'ext');

  it.each(['review', 'product-review', 'external-review'] as const)(
    'own column %s, visit none, only checks_pending: no turn',
    (column) => {
      expect(
        dispatch(input({ column, board, checksGate: column, pr: pending, facts: passed })),
      ).toEqual(nothing);
    },
  );

  it('opens the Review turn on pending checks under an External Review gate', () => {
    expect(
      dispatch(
        input({
          board,
          checksGate: 'external-review',
          pr: pending,
          facts: { marks: [submit('dev')] },
        }),
      ),
    ).toEqual({
      moves: [right('dev', 'review')],
      turn: turn('entry', 'review', 'no_review_on_head'),
    });
  });

  const verdicts = { green: {}, pending, red } as const;
  const starts = ['dev', 'review', 'product-review', 'external-review', 'qa'] as const;
  it.each(
    CHECKS_GATE_COLUMNS.flatMap((gate) =>
      (['green', 'pending', 'red'] as const).flatMap((verdict) =>
        starts.map((column) => ({ gate, verdict, column })),
      ),
    ),
  )(
    '$gate gate, $verdict checks, from $column: ready-to-merge only when green',
    ({ gate, verdict, column }) => {
      const { moves } = dispatch(
        input({ column, board: ALL, checksGate: gate, pr: verdicts[verdict], facts: passed }),
      );
      const reached = moves.some((move) => move.to === 'ready-to-merge');
      expect(reached).toBe(verdict === 'green');
      if (verdict === 'red' && column !== 'dev')
        expect(moves.at(-1)).toEqual(left(column, 'dev', 'checks_red'));
    },
  );
});

describe('dispatchHolds', () => {
  it.each<[string, Changes, ReturnType<typeof dispatchHolds>]>([
    ['nothing holds a task in Dev', {}, []],
    ['a blind GitHub', { githubBlind: true }, ['github_blind']],
    ['a blind Spur', { spurBlind: true }, ['spur_blind']],
    ['a cycle-limit item', { cycleHeld: true }, ['cycle_limit']],
    ['a pending submit', { submitPending: true }, ['submit_pending']],
    [
      'a pending submit while GitHub is blind',
      { submitPending: true, githubBlind: true },
      ['github_blind', 'submit_pending'],
    ],
    ['a failed submit holds nothing', { submitFailed: true }, []],
    ['To Do with an open PR', { column: 'todo' }, []],
    ['To Do with a live worker only', { column: 'todo', openPr: false }, []],
    [
      'To Do with no PR and no worker',
      { column: 'todo', openPr: false, liveWorker: false },
      ['work_not_started'],
    ],
    [
      'Ready for Dev with a live worker while Spur is blind',
      { column: 'ready-for-dev', openPr: false, spurBlind: true },
      ['spur_blind', 'work_not_started'],
    ],
    [
      'Triage with no PR and no worker',
      { column: 'triage', board: ALL, openPr: false, liveWorker: false },
      ['work_not_started'],
    ],
    [
      'To Do with a live worker after a reopen',
      { column: 'todo', openPr: false, reopened: true },
      ['work_not_started'],
    ],
    ['Dev with no PR and no worker', { openPr: false, liveWorker: false }, []],
  ])('%s', (_name, changes, expected) => {
    const held = input(changes);
    expect(dispatchHolds(held)).toEqual(expected);
    // A not-started task in a Todo-group column makes no move and opens no turn.
    if (expected.includes('work_not_started') && !held.githubBlind)
      expect(dispatch(held)).toEqual({ moves: [], turn: null });
  });
});

describe('returnCauses', () => {
  it.each<[string, GateReason[], boolean, ReturnType<typeof returnCauses>]>([
    ['an executor return', ['no_review_on_head'], true, ['executor']],
    [
      'a gate return with mapped reasons',
      ['pr_draft', 'checks_red', 'conflict'],
      false,
      ['draft', 'checks_red', 'conflict'],
    ],
    ['external comments', ['external_comments', 'no_submit_on_head'], false, ['external_comments']],
    [
      'unresolved threads',
      ['unresolved_threads', 'no_submit_on_head'],
      false,
      ['unresolved_threads'],
    ],
    ['an executor return with a conflict', ['conflict'], true, ['executor', 'conflict']],
    ['unmapped reasons only', ['pr_closed', 'no_pr', 'checks_pending'], false, []],
  ])('%s', (_name, gate, byExecutor, expected) => {
    expect(returnCauses(gate, byExecutor)).toEqual(expected);
  });
});

describe('turnReason', () => {
  it.each<[string, Turn, string | undefined, string]>([
    [
      'an entry turn',
      turn('entry', 'dev', 'checks_red', 'conflict'),
      undefined,
      'dev: checks_red, conflict',
    ],
    [
      'an after-submit turn',
      turn('after_submit', 'review', 'no_review_on_head'),
      undefined,
      'review: no_review_on_head',
    ],
    ['a wrap-up turn', wrapUp, undefined, 'done: wrap up'],
    [
      'a reroute keeps the old reason',
      turn('reroute', 'dev', 'no_pr'),
      'dev: no_submit_on_head',
      'dev: no_submit_on_head',
    ],
  ])('%s', (_name, given, rerouted, expected) => {
    expect(turnReason(given, rerouted)).toEqual(expected);
  });
});

describe('mirrorPlacement', () => {
  const READINESS = ['ready', 'not_ready', 'unknown'] as const;
  const SHADOWS = [null, 'todo', 'triage', 'ready-for-dev', 'dev'] as const;
  const cells = [false, true].flatMap((shadowMode) =>
    COLUMN_IDS.flatMap((column) =>
      SHADOWS.flatMap((shadowColumn) =>
        [false, true].flatMap((workStarted) =>
          READINESS.map((readiness) => ({
            shadowMode,
            column,
            shadowColumn,
            workStarted,
            readiness,
          })),
        ),
      ),
    ),
  );

  it.each(cells)(
    'shadowMode $shadowMode, $column, shadow $shadowColumn, workStarted $workStarted, $readiness',
    (cell) => {
      const { shadowMode, column, shadowColumn, workStarted, readiness } = cell;
      const idle = !workStarted && readiness !== 'unknown';
      const target = readiness === 'ready' ? 'ready-for-dev' : 'todo';
      const inGroup = (id: ColumnId | null) => id === 'todo' || id === 'ready-for-dev';
      // Real column: an idle todo or ready-for-dev task goes to the read's target.
      const realMoves = idle && inGroup(column) && column !== target;
      // Shadow column: todo or ready-for-dev follows the target; triage, dev and null stay,
      // except that a null shadow takes the target when the real column moves in shadow mode.
      const nextShadow =
        shadowColumn === null
          ? realMoves && shadowMode
            ? target
            : null
          : inGroup(shadowColumn)
            ? target
            : shadowColumn;
      const shadowMoves = idle && inGroup(column) && nextShadow !== shadowColumn;
      const expected =
        realMoves || shadowMoves ? { column: target, shadowColumn: nextShadow } : null;
      expect(mirrorPlacement(cell)).toEqual(expected);
    },
  );
});

describe('nextColumn', () => {
  const project = { columns: ALL, reposWithoutCi: [], checksGate: 'dev' as const };

  it('orders by the dev flow by default and by the given flow', () => {
    expect(nextColumn(project, 'dev')).toBe('review');
    expect(nextColumn(project, 'dev', 'dev')).toBe('review');
    expect(nextColumn(project, 'todo', 'dev')).toBe('dev');
  });

  it('gives no next column for a column outside the flow', () => {
    expect(nextColumn(project, 'dev', 'reviews')).toBeUndefined();
  });
});
