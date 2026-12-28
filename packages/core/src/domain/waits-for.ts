import {
  COLUMNS,
  formatInstant,
  isTodoGroupColumn,
  sessionSourceLabel,
  SPUR_SOURCE_ID,
  type AddresseeRole,
  type AnyColumnId,
  type ColumnId,
  type FlowId,
  type GateReason,
  type PrState,
  type ReviewsDoneReason,
  type TaskHold,
  type WaitsForKind,
} from '@spur-board/contracts';
import { COMPLETION_RULE, nextColumn, ticketFinished, type CompletionFacts } from './dispatch.ts';
import type { evaluateGate, GateProject } from './gates.ts';

// What `board task --why` says a task waits for, read from the facts `why` already computed. It
// only reads the gate logic; the order of the ladder below is the order of the answer.

/** What a task waits for and who acts next: a role, `human` on GitHub, or null for the board. */
export interface WaitsFor {
  kind: WaitsForKind;
  text: string;
  actor: AddresseeRole | 'human' | null;
}

/** The pull request the gates judge. */
export interface PrRef {
  repo: string;
  number: number;
  state: PrState;
}

/** A fact `why` lists in `waiting`. */
type Waiting = { reason: GateReason; head: string; reviewers?: readonly string[] };

/**
 * What the dispatcher reads about the work besides the PR: the completion facts, a reopen (only an
 * open PR then counts as started work) and a blind GitHub, which stops every move.
 */
export interface WorkFacts extends CompletionFacts {
  reopened: boolean;
  githubBlind: boolean;
}

/** The open turn: `byOperator` when the operator took it over; `wait` while its holder waits. */
interface TurnFacts {
  id: string;
  column: ColumnId;
  addressee: AddresseeRole;
  byOperator: boolean;
  wait?: { reason: string; wakesAt: string };
}

/**
 * The facts of `why`: `project` null when the project left the config, `gate` null when the
 * stored pull request snapshot is missing, `archived` when the dispatcher skips the task.
 */
export type WaitsForFacts =
  | { project: null }
  | { project: GateProject; archived: boolean; gate: null }
  | {
      project: GateProject;
      archived: boolean;
      gate: ReturnType<typeof evaluateGate>;
      column: ColumnId;
      /** The task's flow, whose order `nextColumn` reads; absent means dev. */
      flow?: FlowId;
      holds: readonly TaskHold[];
      /** Blocks of the open cycle-limit and course-check items, in item order. */
      heldBlocks: readonly { id: string; addressee: AddresseeRole }[];
      pendingSha: string | undefined;
      turn: TurnFacts | null;
      /** The open hold; it is the wait while its addressee holds the open turn. */
      hold?: { reason: string; since: string; addressee: AddresseeRole };
      waiting: readonly Waiting[];
      pr: PrRef | null;
      work: WorkFacts;
    };

const columnName = (column: ColumnId) =>
  COLUMNS.find((entry) => entry.id === column)?.name ?? column;

const refOf = (pr: PrRef | null) =>
  pr === null ? 'the pull request' : `${pr.repo}#${String(pr.number)}`;

const by = (actor: AddresseeRole | 'human') => (actor === 'human' ? 'a human' : actor);

const wait = (kind: WaitsForKind, text: string, actor: WaitsFor['actor'] = null): WaitsFor => ({
  kind,
  text: actor === null ? text : `${text} (${by(actor)})`,
  actor,
});

/** A wait before its actor joins the text: a gate shows the bare text. */
type Wait = [kind: WaitsForKind, text: string, actor: WaitsFor['actor']];

/**
 * How `waitsFor` words a wait. `plain`: without block IDs, the reasons people and agents gave,
 * and the names of configured session providers.
 */
interface Wording {
  plain?: boolean;
}

/** The open turn, its actor the operator who took it over, and its holder's wait on one line. */
function turnWait(turn: TurnFacts, tz: string, { plain }: Wording): WaitsFor {
  const actor = turn.byOperator ? 'operator' : turn.addressee;
  const line = wait('turn', `${columnName(turn.column)} turn ${turn.id}`, actor);
  if (turn.wait === undefined) return line;
  const until = formatInstant(turn.wait.wakesAt, tz);
  if (plain === true) return { ...line, text: `${line.text}, waiting until ${until}` };
  const reason = turn.wait.reason.replace(/\s+/g, ' ').trim();
  return { ...line, text: `${line.text}, waiting until ${until} for ${reason}` };
}

const NEXT_PASS_TO_DONE = 'the next dispatcher pass to move it to done';
const TICKET_WITHOUT_WORK = 'ticket to close, with no open PR and no live worker';

/**
 * Whether completion, which bypasses every gate and turn, judges the task now: a done ticket, or a
 * merged PR the gates judge (an unconfirmed ticket holds the task before it).
 */
const completes = (pr: PrRef | null, work: WorkFacts) => work.ticketDone || pr?.state === 'merged';

/** How a wait names a session source: any session provider is `a session provider` when plain. */
const sourceLabel = (source: string, { plain }: Wording) =>
  source !== SPUR_SOURCE_ID && plain === true ? 'a session provider' : sessionSourceLabel(source);

/** The labels of the worker set's sources not yet fresh, each once. */
const waitedLabels = (sources: readonly string[], wording: Wording) => [
  ...new Set(sources.map((source) => sourceLabel(source, wording))),
];

/** `A`, `A and B`, `A, B and C`; undefined for no names. */
function listOf(names: readonly string[]): string | undefined {
  const last = names.at(-1);
  if (last === undefined) return undefined;
  return names.length === 1 ? last : `${names.slice(0, -1).join(', ')} and ${last}`;
}

/**
 * The fresh polls a finished ticket still waits for. A worker set of Spur alone keeps one fixed
 * text; a set with a session provider names each source not yet fresh, then GitHub when a
 * repository is not.
 */
function freshPolls(work: WorkFacts, wording: Wording): string {
  const legacy = 'fresh polls of Spur and every GitHub repository since the last change';
  if (work.waitedSources === undefined) return legacy;
  const names = waitedLabels(work.waitedSources, wording);
  if (!work.allGithubReposReady) names.push('every GitHub repository');
  const list = listOf(names);
  return list === undefined ? legacy : `fresh polls of ${list} since the last change`;
}

/**
 * The sources the Spur hold waits for. When the hold comes from a finished ticket outside Done with
 * no merged PR (`dispatchHolds`), each source of a mixed worker set not yet fresh; otherwise a blind
 * source alone holds the task, and the text names the one source the hold names, Spur when it
 * names none.
 */
function unreadable(facts: Read, wording: Wording): string {
  const completing =
    facts.column !== 'done' && facts.pr?.state !== 'merged' && ticketFinished(facts.work);
  const waited = completing
    ? listOf(waitedLabels(facts.work.waitedSources ?? [], wording))
    : undefined;
  return waited ?? sourceLabel(facts.work.spurBlindSource ?? SPUR_SOURCE_ID, wording);
}

/**
 * What completion waits for, by the first unmet condition of `COMPLETION_RULE`: a merged PR or a
 * finished ticket with fresh polls moves the task. An open PR completes it once merged, or once
 * closed when no worker is live; a live worker otherwise blocks only the closed-ticket route.
 */
function completionWait(pr: PrRef | null, work: WorkFacts, wording: Wording): Wait {
  if (COMPLETION_RULE.reason(pr, work) !== null) return ['board', NEXT_PASS_TO_DONE, null];
  if (pr?.state === 'open')
    return work.liveWorker
      ? ['merge', `merge of ${refOf(pr)}`, 'human']
      : ['merge', `merge of ${refOf(pr)} or close it unmerged`, 'human'];
  if (work.hasOpenLinkedPr) return ['merge', 'an open linked PR to merge or close', 'human'];
  if (work.liveWorker) return ['work', 'the worker session to end, with no open PR', null];
  // The ticket is finished; what absenceReady still misses is fresh, complete, unblind polls.
  return ['board', freshPolls(work, wording), null];
}

/** What work start waits for: after a reopen only an open PR counts. */
const workToStart = (work: WorkFacts): Wait =>
  work.reopened
    ? ['work', 'work to start: an open PR (the ticket was reopened)', null]
    : ['work', 'work to start: an open PR or a live worker', null];

/** The waits-for line of each fact GitHub or the board has not settled, by its gate reason. */
const WAITING: Partial<Record<GateReason, (entry: Waiting, pr: PrRef | null) => WaitsFor>> = {
  checks_pending: ({ head }) => wait('checks', `CI on ${head.slice(0, 8)}`),
  checks_red: ({ head }) => wait('checks', `green checks on ${head.slice(0, 8)}`),
  mergeable_unknown: ({ head }) =>
    wait('github', `GitHub to compute mergeability on ${head.slice(0, 8)}`),
  comment_history_incomplete: ({ head }) =>
    wait('board', `the board to read the full PR comment history on ${head.slice(0, 8)}`),
  merge_state_unknown: () => wait('github', 'GitHub to compute the merge state'),
  review_rule_unreadable: () =>
    wait('github', 'the GitHub review rule for the base branch to be readable'),
  awaiting_required_reviewers: ({ reviewers }) =>
    wait('approval', `review by ${(reviewers ?? []).join(', ')}`, 'human'),
  review_rule_blocked: () => wait('approval', 'the GitHub review rule to pass', 'human'),
  changes_requested: (_entry, pr) =>
    wait('approval', `a new review of the requested changes on ${refOf(pr)}`, 'human'),
};

type Read = Extract<WaitsForFacts, { column: ColumnId }>;

/**
 * What stops the dispatcher before it judges the task, in its own order: `dispatch()` returns at
 * once while GitHub is blind or a submit is pending, and the pass skips a task whose ticket is not
 * confirmed after a merge (`app/dispatch.ts`).
 */
function stopped(facts: Read): Wait | undefined {
  if (facts.work.githubBlind) return ['github', 'GitHub to be readable', null];
  if (facts.holds.includes('submit_pending'))
    return ['board', `confirmation of submit ${(facts.pendingSha ?? '').slice(0, 7)}`, null];
  if (facts.holds.includes('ticket_unconfirmed')) return ['ticket', 'ticket to close', null];
  return undefined;
}

/** What `why` reads about a reviews task. */
interface ReviewsWaitFacts {
  /** The task key: the pull request it names. */
  ref: string;
  /** Who archived the task, or null while it is on the board. */
  archived: 'board' | 'operator' | null;
  /** The column the dispatcher works from: the shadow column in shadow mode. */
  column: AnyColumnId;
  /** Why the task is in Done; undefined outside Done. */
  doneReason: ReviewsDoneReason | undefined;
  /** The cancelled turn whose reviewer is not confirmed stopped, as its ID. */
  cancelling: string | null;
  /** The open turn of the round. */
  turn: { id: string; column: AnyColumnId; addressee: AddresseeRole } | null;
  /** A round on `head` ended without a review of ours: no turn opens until one or a new request. */
  held: boolean;
  /** The head of the pull request, lowercase; null without a snapshot. */
  head: string | null;
  /** A dev task on the board holds the pull request, so an ended reviews task stays ended. */
  onDevTask: boolean;
}

/** What brings an ended reviews task back, by why it ended; nothing after a merge. */
const BACK: Partial<Record<ReviewsDoneReason, string>> = {
  closed: 'a reopen',
  request_withdrawn: 'a new review request',
  skipped: 'a new head or a new review request',
};

/**
 * What a reviews task waits for, by the first that holds: once the operator archived it, nothing,
 * since `task add` refuses its key and no reopen brings it back; once it ended, nothing, with what
 * returns it to the board or to the round rules unless a dev task holds its pull request; the
 * confirmation that the reviewer of a cancelled turn stopped; the open turn of its round; after a
 * round that ended without a review of ours, that review or a new request; else the merge or close
 * of its pull request `ref`, which ends it.
 */
export function reviewsWait(facts: ReviewsWaitFacts): WaitsFor {
  const { ref, archived, column, doneReason, turn } = facts;
  if (archived === 'operator')
    return wait(
      'archived',
      `nothing: the operator archived the task; a reopen of ${ref} does not bring it back`,
    );
  const back = doneReason === undefined || facts.onDevTask ? undefined : BACK[doneReason];
  const ended = `nothing: ${ref} ended (${doneReason === 'skipped' ? 'skipped: trivial change' : (doneReason ?? 'closed')})`;
  if (archived === 'board')
    return wait('archived', back === undefined ? ended : `${ended}; ${back} brings the task back`);
  if (column === 'done')
    return wait('done', back === undefined ? ended : `${ended}; ${back} returns it`);
  if (facts.cancelling !== null)
    return wait(
      'turn',
      `turn ${facts.cancelling} cancelled, its reviewer to be confirmed stopped`,
      'orchestrator:agent-review',
    );
  if (turn !== null) return wait('turn', `${turn.column} turn ${turn.id}`, turn.addressee);
  if (facts.held)
    return wait(
      'work',
      `a review of ours on ${ref}, or a new review request: the round on ${(facts.head ?? '').slice(0, 7)} ended without one`,
    );
  return wait('merge', `merge or close of ${ref}`, 'human');
}

/** What the task waits for: the first rung of the ladder that matches, times in the zone `tz`. */
export function waitsFor(facts: WaitsForFacts, tz: string, wording: Wording = {}): WaitsFor {
  if (facts.project === null) return wait('config', 'the project in config.yaml', 'operator');
  if (facts.archived)
    return wait(
      'archived',
      'nothing while the task is archived; unarchive it to resume',
      'operator',
    );
  if (facts.gate === null) return wait('board', 'the first poll of the linked PR');
  const { holds, gate, column, project, pr } = facts;
  const stop = stopped(facts);
  if (stop !== undefined) return wait(...stop);
  // Completion that fires moves the task before any turn or gate counts (dispatch() checks it
  // first in its loop); completion that would not fire leaves the turn as it is.
  if (column !== 'done' && COMPLETION_RULE.reason(pr, facts.work) !== null)
    return wait('board', NEXT_PASS_TO_DONE);
  if (holds.includes('cycle_limit')) {
    const [first] = facts.heldBlocks;
    return first === undefined
      ? wait('answer', 'clearing of the cycle-limit or course-check item', 'operator')
      : wait(
          'answer',
          wording.plain === true
            ? 'answer to the open cycle-limit or course-check question'
            : `answer to ${facts.heldBlocks.map((block) => block.id).join(', ')}`,
          first.addressee,
        );
  }
  if (facts.turn !== null)
    return facts.hold?.addressee === facts.turn.addressee
      ? wait(
          'answer',
          `answer from outside the Board${wording.plain === true ? '' : `: ${facts.hold.reason.replace(/\s+/g, ' ').trim()}`}, on hold since ${formatInstant(facts.hold.since, tz)}`,
          'human',
        )
      : turnWait(facts.turn, tz, wording);
  if (holds.includes('spur_blind'))
    return wait('spur', `${unreadable(facts, wording)} to be readable`);
  // A gate that fails on a fact not known yet holds the task before completion can still come.
  const [waiting] = facts.waiting;
  const fact = waiting === undefined ? undefined : WAITING[waiting.reason]?.(waiting, pr);
  if (fact !== undefined) return fact;
  if (column !== 'done' && completes(pr, facts.work))
    return wait(...completionWait(pr, facts.work, wording));
  if (holds.includes('work_not_started')) return wait(...workToStart(facts.work));
  if (column === 'done') return wait('done', 'nothing, the task is done');
  if (gate.ok) {
    const next = nextColumn(project, column, facts.flow);
    if (next === undefined || next === 'done')
      return pr?.state === 'open'
        ? wait('merge', `merge of ${refOf(pr)}`, 'human')
        : wait('ticket', TICKET_WITHOUT_WORK);
    return wait('board', `the next dispatcher pass to move it to ${next}`);
  }
  if (gate.column === column) {
    if (column === 'ready-to-merge' && gate.reasons.every((reason) => reason === 'not_merged'))
      return wait('merge', `merge of ${refOf(pr)}`, 'human');
    if (column === 'external-review' && gate.reasons.includes('not_approved'))
      return wait('approval', `approval of ${refOf(pr)} by an external reviewer`, 'human');
    return wait('gate', `${columnName(column)} exit: ${gate.reasons.join(', ')}`);
  }
  return wait('board', `the next dispatcher pass to move it back to ${gate.column}`);
}

/**
 * What one gate waits for when its conditions do not say it: the enabled Done gate of a task not
 * in Done, and the To Do group gate of the column a task sits in before work starts. The Done gate
 * names what stops the dispatcher first, so it never promises a pass that cannot act. `wording`
 * as in `waitsFor`.
 */
export function gateWaitsFor(
  gate: { column: ColumnId; enabled: boolean },
  facts: Read,
  wording: Wording = {},
): string | undefined {
  if (facts.archived) return undefined;
  if (gate.column === 'done' && gate.enabled && facts.column !== 'done') {
    const stop = stopped(facts);
    if (stop !== undefined) return stop[1];
    if (completes(facts.pr, facts.work)) return completionWait(facts.pr, facts.work, wording)[1];
    return facts.pr?.state === 'open'
      ? `merge of ${refOf(facts.pr)}, then the ticket to close`
      : TICKET_WITHOUT_WORK;
  }
  if (
    isTodoGroupColumn(gate.column) &&
    gate.column === facts.column &&
    facts.holds.includes('work_not_started')
  )
    return (
      completes(facts.pr, facts.work)
        ? completionWait(facts.pr, facts.work, wording)
        : workToStart(facts.work)
    )[1];
  return undefined;
}
