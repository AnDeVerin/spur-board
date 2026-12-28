import {
  COLUMNS,
  COLUMN_IDS,
  FLOW_COLUMN_IDS,
  GATE_REASONS,
  isTodoGroupColumn,
  type AddresseeRole,
  type AnyColumnId,
  type ColumnId,
  type FlowId,
  type GateReason,
  type MoveReason,
  type ReadinessState,
  type TaskHold,
} from '@spur-board/contracts';
import {
  evaluateGate,
  HOLD_ONLY,
  type GateMark,
  type GateProject,
  type ReturnCause,
  type TaskGateFacts,
  threadsGated,
} from './gates.ts';

// The dispatcher's rules over one task, with no store and no clock: from the task's column and
// facts it runs the whole cascade in memory and returns the moves and at most one turn. The app
// layer applies them inside the caller's transaction.

/** The turns of the task's current visit `(column, column_epoch)`, newest first. */
interface VisitTurn {
  /**
   * `unclosed`: the newest turn is not closed. `submitted`: it was closed by a submit. `none`: no
   * turn, or the newest was closed as archived, moved or rerouted.
   */
  visit: 'none' | 'unclosed' | 'submitted';
  /** The unclosed turn was taken (acked). */
  open: boolean;
  /** The unclosed turn is the operator's and nobody took it. */
  operatorUntaken: boolean;
  /** The unclosed turn was opened on a PR head other than the current one. */
  headMoved: boolean;
}

interface DispatchInput {
  column: ColumnId;
  project: GateProject;
  facts: TaskGateFacts;
  /** Reopen evidence from a hidden PR, or a reopened ticket while the task is in Done. */
  reopened: boolean;
  /** The current ticket is in a configured done status. */
  ticketDone: boolean;
  /** Any open unbanned linked PR, including conflict links, past the reopen floor. */
  hasOpenLinkedPr: boolean;
  /** Every configured repository is unblind with a complete poll started after the task changed. */
  allGithubReposReady: boolean;
  /** Every source of the task's worker set is unblind with a complete poll started after the task changed. */
  spurReady: boolean;
  /** The task has an open PR link past its reopen floor. */
  openPr: boolean;
  /** GitHub has no fresh view of the task: blind, or no complete poll since start. */
  githubBlind: boolean;
  /** A source of the task's worker set has no fresh view: blind, or no complete poll since start. */
  spurBlind: boolean;
  /**
   * The source of the task's worker set that `spurBlind` or `spurReady` waits on, for the wait
   * text; absent means Spur.
   */
  spurBlindSource?: string;
  /** A worker session linked to the task is live, as Spur last reported. */
  liveWorker: boolean;
  /** An active cycle-limit or course-check item holds the task. */
  cycleHeld: boolean;
  /** A turn submit of the current visit waits for a poll to confirm its head: nothing moves. */
  submitPending: boolean;
  /**
   * A pending turn submit failed (head moved, PR closed, no PR), in the current visit or in the
   * visit a left move with no turn left: its turn goes back to the executor even on a closed PR,
   * or after a left move to the target column's executor.
   */
  submitFailed: boolean;
  turn: VisitTurn;
}

interface DispatchMove {
  from: ColumnId;
  to: ColumnId;
  reason: MoveReason;
  /** The failing reasons; present only on a `gate_broken` move. */
  gate?: GateReason[];
}

interface DispatchTurn {
  column: ColumnId;
  /** The failing gate reasons at `column`; empty for a wrap-up turn. */
  reasons: GateReason[];
  kind: 'entry' | 'after_submit' | 'wrap_up' | 'reroute';
}

interface DispatchResult {
  moves: DispatchMove[];
  turn: DispatchTurn | null;
  /**
   * The column whose submits the result voids, marks kept: set with an `after_submit` turn and
   * with any Dev turn that hands over new feedback, so the submit before it cannot pass the gate
   * past the work that turn hands over.
   */
  voids?: ColumnId;
}

/** No rule cycles, so a real cascade ends long before this; the bound is a guard. */
const STEP_BOUND = 2 * COLUMN_IDS.length;

const NO_TURN: VisitTurn = {
  visit: 'none',
  open: false,
  operatorUntaken: false,
  headMoved: false,
};

const indexOf = (column: ColumnId) => COLUMN_IDS.indexOf(column);

function orchestratorOf(project: GateProject, column: ColumnId): string {
  return project.columns.find((c) => c.id === column)?.orchestrator ?? 'none';
}

/**
 * Whether a column with orchestrator `none` goes to the operator, not the worker: Review, Product
 * Review, QA and Ready to Merge. Dev falls back to the worker, Done opens a wrap-up turn only for
 * a live worker, External Review waits with no turn and the Todo group opens none.
 */
export function operatorWhenUnbound(column: ColumnId): boolean {
  return (
    column === 'review' ||
    column === 'product-review' ||
    column === 'qa' ||
    column === 'ready-to-merge'
  );
}

/**
 * Who executes a column's turn: its orchestrator project, the operator, or for a column with
 * no orchestrator the operator in Review, Product Review, QA and Ready to Merge, elsewhere the
 * live worker, else the operator.
 */
export function turnExecutor(
  column: ColumnId,
  columnOrchestrator: string,
  hasLiveWorker: boolean,
): AddresseeRole {
  if (columnOrchestrator === 'operator') return 'operator';
  if (columnOrchestrator !== 'none') return `orchestrator:${column}`;
  return hasLiveWorker && !operatorWhenUnbound(column) ? 'worker' : 'operator';
}

/** The column's turns go to the operator: bound to `operator`, or unbound and operator-run. */
function operatorExecutes(project: GateProject, column: ColumnId): boolean {
  const executor = orchestratorOf(project, column);
  return executor === 'operator' || (executor === 'none' && operatorWhenUnbound(column));
}

/** The column's turns go to the worker: unbound and not operator-run. */
function workerExecutes(project: GateProject, column: ColumnId): boolean {
  return orchestratorOf(project, column) === 'none' && !operatorWhenUnbound(column);
}

const groupOf = (column: ColumnId) => COLUMNS.find((c) => c.id === column)?.group ?? null;

/**
 * The next enabled column of the project right of `column` in the order of `flow` (dev by
 * default), if any; undefined when `column` is not in the flow. From a column of a group it skips
 * the rest of that group, so a task leaves the group in one move.
 */
export function nextColumn(
  project: GateProject,
  column: ColumnId,
  flow: FlowId = 'dev',
): ColumnId | undefined {
  const ids: readonly AnyColumnId[] = FLOW_COLUMN_IDS[flow];
  const at = ids.indexOf(column);
  if (at === -1) return undefined;
  const group = groupOf(column);
  return project.columns.find(
    (c) => c.enabled && ids.indexOf(c.id) > at && (group === null || groupOf(c.id) !== group),
  )?.id;
}

/** A left move voids visit submits of `to` and right of it; review marks and QA stay. */
function dropSubmits(marks: readonly GateMark[], to: ColumnId): GateMark[] {
  return marks.filter(
    (mark) => mark.kind === 'mark' || mark.column === 'qa' || indexOf(mark.column) < indexOf(to),
  );
}

/** Whether work on the task started: it has an open PR, or a live worker and no reopen. */
function workStarted(input: DispatchInput): boolean {
  const workerLive = input.liveWorker && !input.spurBlind;
  return input.openPr || (!input.reopened && workerLive);
}

/**
 * Where a GitHub Project mirror puts the task, or null to leave it. For an idle task whose real
 * column is To Do or Ready for Dev, the Project's readiness picks the target: `ready` is Ready for
 * Dev, `not_ready` is To Do. The real column goes to the target, and so does a shadow column in
 * To Do or Ready for Dev, even when the real column is already there. A shadow column anywhere
 * else (Triage, Dev and right of it) stays. A null shadow column stays null, unless the real
 * column moves in shadow mode. `unknown` (no complete read, or the task missing from it), started
 * work and every other real column stay put.
 */
export function mirrorPlacement(input: {
  column: ColumnId;
  shadowColumn: ColumnId | null;
  shadowMode: boolean;
  workStarted: boolean;
  readiness: ReadinessState | 'unknown';
}): { column: 'todo' | 'ready-for-dev'; shadowColumn: ColumnId | null } | null {
  if (input.workStarted || input.readiness === 'unknown') return null;
  if (!isMirrored(input.column)) return null;
  const target = input.readiness === 'ready' ? 'ready-for-dev' : 'todo';
  const moved = input.column !== target;
  const shadowColumn =
    input.shadowColumn === null
      ? moved && input.shadowMode
        ? target
        : null
      : isMirrored(input.shadowColumn)
        ? target
        : input.shadowColumn;
  if (!moved && shadowColumn === input.shadowColumn) return null;
  return { column: target, shadowColumn };
}

function isMirrored(column: ColumnId): column is 'todo' | 'ready-for-dev' {
  return column === 'todo' || column === 'ready-for-dev';
}

/** What completion reads besides the PR; `board task --why` reads the same facts. */
export type CompletionFacts = Pick<
  DispatchInput,
  | 'ticketDone'
  | 'hasOpenLinkedPr'
  | 'liveWorker'
  | 'allGithubReposReady'
  | 'spurReady'
  | 'spurBlind'
  | 'spurBlindSource'
>;

function ticketFinished(input: CompletionFacts): boolean {
  return input.ticketDone && !input.hasOpenLinkedPr && !input.liveWorker;
}

function absenceReady(input: CompletionFacts): boolean {
  return ticketFinished(input) && input.allGithubReposReady && input.spurReady && !input.spurBlind;
}

/** Completion is separate from gate progression and can bypass every ordinary gate. */
export const COMPLETION_RULE = {
  to: 'done' as const,
  text: 'From any column other than Done, completion bypasses normal gates: an eligible linked merged PR with a done ticket, or a closed ticket with no open linked PR and no live worker after every configured repository and Spur have fresh, complete, non-blind observations since the task changed. These are alternative completion routes, not additional gate requirements. Neither route moves while GitHub is blind (including no fresh complete poll since startup) or a submit is pending.',
  reason(
    pr: Pick<NonNullable<TaskGateFacts['pr']>, 'state'> | null,
    input: CompletionFacts,
  ): 'merged' | 'ticket_done_no_pr' | null {
    if (pr?.state === 'merged') return 'merged';
    return absenceReady(input) ? 'ticket_done_no_pr' : null;
  },
};

/** The completion route shown by policy reads, beside rather than within normal exit gates. */
export function describeCompletion() {
  return { to: COMPLETION_RULE.to, text: COMPLETION_RULE.text };
}

/**
 * What holds the dispatcher on the task now: a blind GitHub or a pending submit stops it, a blind
 * Spur defers a worker's turn, an active cycle-limit or course-check item stops every turn and
 * move right, and the Todo group (To Do, Triage, Ready for Dev) waits for the work to start. The
 * last is judged at the task's column, while `dispatch` judges it at each column the cascade
 * reaches.
 */
export function dispatchHolds(input: DispatchInput): TaskHold[] {
  const holds: TaskHold[] = [];
  if (
    input.githubBlind ||
    (input.column !== 'done' &&
      input.facts.pr?.state !== 'merged' &&
      ticketFinished(input) &&
      !input.allGithubReposReady)
  )
    holds.push('github_blind');
  if (
    input.spurBlind ||
    (input.column !== 'done' &&
      input.facts.pr?.state !== 'merged' &&
      ticketFinished(input) &&
      !input.spurReady)
  )
    holds.push('spur_blind');
  if (input.submitPending) holds.push('submit_pending');
  if (input.cycleHeld) holds.push('cycle_limit');
  if (isTodoGroupColumn(input.column) && !workStarted(input) && !absenceReady(input))
    holds.push('work_not_started');
  return holds;
}

/**
 * Whether session blindness alone kept `result`, the dispatch of `input`, from opening a Dev
 * turn: the same input with every session source readable opens one. A turn a blind GitHub, a
 * pending submit, a cycle limit or a course check holds back is not one.
 */
export function sessionDeferredDev(input: DispatchInput, result: DispatchResult): boolean {
  return (
    input.spurBlind &&
    result.turn === null &&
    dispatch({ ...input, spurBlind: false }).turn?.column === 'dev'
  );
}

/**
 * Runs the dispatcher cascade from the task's column: each step moves the task or ends with at
 * most one turn for its column. A turn whose executor is the worker (an unbound Dev or Done) is
 * deferred while Spur is blind. A Ready to Merge run by the operator opens no turn after a submit
 * while only the merge is missing, unless that submit failed.
 */
export function dispatch(input: DispatchInput): DispatchResult {
  const moves: DispatchMove[] = [];
  if (input.githubBlind || input.submitPending) return { moves, turn: null };
  const { project, reopened, cycleHeld } = input;
  const workerLive = input.liveWorker && !input.spurBlind;
  const started = workStarted(input);
  // A left move resets `turn`, so the failed submit is judged on the input visit: the one it was
  // made in, or a visit with no turn yet that a deferred hand-back carried it to.
  const handsBack = input.submitFailed && input.turn.visit !== 'unclosed';
  let { column, facts, turn } = input;
  const move = (to: ColumnId, reason: MoveReason, gate?: GateReason[]) => {
    moves.push({ from: column, to, reason, ...(gate === undefined ? {} : { gate }) });
    if (indexOf(to) < indexOf(column)) facts = { ...facts, marks: dropSubmits(facts.marks, to) };
    column = to;
    turn = NO_TURN;
  };
  const result = (next: DispatchTurn | null): DispatchResult => {
    const deferred = next !== null && input.spurBlind && workerExecutes(project, next.column);
    const opened = cycleHeld || deferred ? null : withThreads(next);
    // Only a Dev turn hands over feedback, and none from an incomplete history (applyOn).
    const handsOver =
      opened?.column === 'dev' &&
      facts.commentHistory === 'complete' &&
      facts.unhandledExternalComments > 0;
    return opened !== null && (opened.kind === 'after_submit' || handsOver)
      ? { moves, turn: opened, voids: opened.column }
      : { moves, turn: opened };
  };

  // A Dev turn names unresolved threads whenever a column of the project requires them resolved,
  // even where Dev's own gate ignores them, so the worker resolves them before moving right.
  const withThreads = (next: DispatchTurn | null): DispatchTurn | null => {
    if (next?.column !== 'dev' || !threadsGated(project, facts) || facts.unresolvedThreads === 0)
      return next;
    const { reasons } = next;
    if (reasons.some((r) => r === 'no_pr' || r === 'pr_closed' || r === 'unresolved_threads'))
      return next;
    const added = new Set<GateReason>([...reasons, 'unresolved_threads']);
    return { ...next, reasons: GATE_REASONS.filter((reason) => added.has(reason)) };
  };

  for (let step = 0; step < STEP_BOUND; step++) {
    const merged = facts.pr?.state === 'merged';
    if (column === 'done') {
      if (reopened && !merged && !input.ticketDone) {
        move('todo', 'ticket_reopened');
        continue;
      }
      if (turn.visit !== 'none') return result(null);
      const executor = orchestratorOf(project, 'done');
      const agent = executor === 'none' ? workerLive : executor !== 'operator';
      return result(agent ? { column, reasons: [], kind: 'wrap_up' } : null);
    }
    const completion = COMPLETION_RULE.reason(facts.pr, input);
    if (completion !== null) {
      move(COMPLETION_RULE.to, completion);
      continue;
    }
    // The reopen hid the task's only PR, merged before it but seen merged later: To Do, as from Done.
    if (reopened && facts.pr === null && column !== 'todo') {
      move('todo', 'ticket_reopened');
      continue;
    }
    const gate = evaluateGate(column, facts, project);
    if (gate.ok) {
      if (isTodoGroupColumn(column) && !started) return result(null);
      const next = nextColumn(project, column, facts.flow);
      if (cycleHeld || next === undefined || next === 'done') return result(null);
      move(next, 'gate_passed');
      continue;
    }
    const reasons = [...gate.reasons];
    if (gate.column !== column) {
      // A taken turn holds the task, unless a new head closed it: no mark counts on that head.
      const held = turn.open && !turn.headMoved;
      if (cycleHeld || held || reasons.every((reason) => HOLD_ONLY.has(reason))) {
        return result(null);
      }
      move(gate.column, 'gate_broken', reasons);
      continue;
    }
    const executor = orchestratorOf(project, column);
    if (column === 'external-review' && executor === 'none') return result(null);
    // A closed PR opens no turn, except to hand back a pending submit it failed.
    if (reasons.includes('pr_closed') && !handsBack) return result(null);
    switch (turn.visit) {
      case 'none':
        // Right of Dev a hold-only wait (checks running at the checksGate column) is no work.
        if (column !== 'dev' && reasons.every((reason) => HOLD_ONLY.has(reason)))
          return result(null);
        return result({ column, reasons, kind: 'entry' });
      case 'unclosed':
        return result(
          turn.operatorUntaken && workerExecutes(project, column) && workerLive
            ? { column, reasons, kind: 'reroute' }
            : null,
        );
      case 'submitted':
        if (
          column === 'ready-to-merge' &&
          !input.submitFailed &&
          operatorExecutes(project, column) &&
          reasons.every((reason) => reason === 'not_merged')
        )
          return result(null);
        return result(
          reasons.some((reason) => !HOLD_ONLY.has(reason))
            ? { column, reasons, kind: 'after_submit' }
            : null,
        );
    }
  }
  return result(null);
}

const CAUSE_OF: Partial<Record<GateReason, ReturnCause>> = {
  checks_red: 'checks_red',
  conflict: 'conflict',
  pr_draft: 'draft',
  external_comments: 'external_comments',
  unresolved_threads: 'unresolved_threads',
};

/**
 * The cycle causes of a return to Dev: `executor` when the column executor returned it with a
 * block, then one cause per gate reason that maps to one. Other reasons give no cause.
 */
export function returnCauses(gate: readonly GateReason[], byExecutor: boolean): ReturnCause[] {
  const causes: ReturnCause[] = byExecutor ? ['executor'] : [];
  for (const reason of gate) {
    const cause = CAUSE_OF[reason];
    if (cause !== undefined && !causes.includes(cause)) causes.push(cause);
  }
  return causes;
}

/**
 * The reason text of a new turn: `<column>: <reason>, <reason>`, or `done: wrap up`. A reroute
 * keeps the reason of the operator turn it replaces, given as `rerouted`.
 */
export function turnReason(turn: DispatchTurn, rerouted?: string): string {
  if (turn.kind === 'wrap_up') return 'done: wrap up';
  if (turn.kind === 'reroute' && rerouted !== undefined) return rerouted;
  return `${turn.column}: ${turn.reasons.join(', ')}`;
}
