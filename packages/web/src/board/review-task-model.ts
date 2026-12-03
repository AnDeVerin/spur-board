// The task view of a review request as data: its facts, rounds, action hints and form texts,
// before any markup. What comes from the status row has a fallback from `task.get`: a task of
// another project has no row.
import type { ChipTone } from '../ds/index.ts';
import { safeExternalUrl, taskLinkHref } from '../lib/links.ts';
import type { BoardColumns } from './columns-data.ts';
import type { BoardTask } from './data.ts';
import { age } from './card.ts';
import { clockTime, isDevColumn, isReviewsTask, shortKey, type BoardRow } from './model.ts';
import {
  doneWords,
  enteredAt,
  requestPr,
  requestRef,
  sameRef,
  verdictWords,
  workedColumn,
} from './reviews.ts';
import { whyRows, type WhyRow } from './task-model.ts';

type Round = NonNullable<BoardTask['rounds']>[number];
type Report = NonNullable<Round['report']>;
type OwnReview = NonNullable<BoardTask['ownReviews']>[number];
type RoundRefusal = NonNullable<NonNullable<BoardRow['review']>['roundRefusals']>[number];

const MISSING = 'no review found on GitHub';

/** The column the task is worked in, as `task.get` tells it: the shadow one in shadow mode. */
const atColumn = ({ why, task }: BoardTask) => why?.column ?? task.column;

/** A reviews task; one without `flow` from an older daemon is told by its column. */
export const isRequest = (value: BoardTask): boolean =>
  isReviewsTask(value.task) || !isDevColumn(atColumn(value));

/**
 * Whether the operator reviews the request now. A merged, closed or archived one keeps its owner,
 * so `reviewOwner` alone never tells.
 */
export const isYours = (value: BoardTask): boolean =>
  value.task.reviewOwner === 'operator' &&
  value.task.doneReason === undefined &&
  atColumn(value) !== 'done' &&
  value.task.membership !== 'archived';

const sha = (head: string) => head.slice(0, 7);

/** UTC `hh:mm`, with the date when `iso` is on another day than `now`. */
function clock(iso: string, now: number): string {
  if (iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10)) return clockTime(iso);
  const date = new Date(iso);
  const month = date.toLocaleString('en', { month: 'short', timeZone: 'UTC' });
  return `${month} ${String(date.getUTCDate())} ${clockTime(iso)}`;
}

const rounds = (value: BoardTask) => value.rounds ?? [];
/** The open `agent-review` turn: the round that runs, or the one that waits to be taken. */
const openTurn = ({ turn }: BoardTask) => (turn?.column === 'agent-review' ? turn : null);
const isRunning = (value: BoardTask) => (openTurn(value)?.taken ?? null) !== null;

// ---- Header and title block -------------------------------------------------------------------

/**
 * The column and the time in it, as the header shows them. The name is `columns.describe`'s, else
 * the column id; no time without the row's `review` or while the row is in another column.
 */
export function requestHeader(
  value: BoardTask,
  row: BoardRow | undefined,
  columns: BoardColumns | undefined,
  statusReadAt: number | undefined,
): { column: string; time: string | undefined } {
  const id = atColumn(value);
  const name = columns?.projects
    .find((project) => project.id === value.task.project)
    ?.flows?.find((flow) => flow.id === 'reviews')
    ?.columns.find((column) => column.id === id)?.name;
  const since = row?.review !== undefined && workedColumn(row) === id ? enteredAt(row) : null;
  return {
    column: (name ?? id).toUpperCase(),
    time: since === null || statusReadAt === undefined ? undefined : age(since, statusReadAt),
  };
}

/** The task's link to the pull request it is worked on. */
const prLink = ({ links, task }: BoardTask) =>
  links.find(({ kind, ref }) => kind === 'pr' && sameRef(ref, requestRef(task)));

const ENDED: ReadonlySet<string> = new Set(['merged', 'closed', 'merged_before_review']);

/**
 * How the pull request the task is worked on ended; null while it is open. Its last read state
 * tells, from the row's facts, else from the task's link. `doneReason` is why the task went to Done:
 * a reopen can leave it behind, so it decides only with no state read.
 */
function endedWords(value: BoardTask, row: BoardRow | undefined): string | null {
  const { doneReason } = value.task;
  const words =
    doneReason !== undefined && ENDED.has(doneReason)
      ? (doneWords(value.task)?.words ?? null)
      : null;
  const state = (row && requestPr(row)?.state) ?? prLink(value)?.state;
  if (state === undefined) return words;
  if (state === 'open') return null;
  return state === 'merged' && doneReason === 'merged_before_review' ? words : state;
}

/** The pull request page and its name: from the row's facts, else from the task's link. */
export function requestLink(
  value: BoardTask,
  row: BoardRow | undefined,
): { href: string; label: string } | null {
  const pr = row && requestPr(row);
  const link = prLink(value);
  const href = pr ? safeExternalUrl(pr.url) : link ? taskLinkHref(link) : null;
  if (href === null) return null;
  const ref = pr ? `${pr.repo}#${String(pr.number)}` : (link?.ref ?? '');
  return { href, label: `Open on GitHub, ${ref.replace('#', ' #')}` };
}

// ---- Facts ------------------------------------------------------------------------------------

const STATES: Readonly<Record<string, string>> = {
  author: 'waiting for the author',
  approved: 'approved: waiting for the merge',
};

/** Whether the request waits in Review for a round: a turn nobody took, or one is due. */
const isQueued = (value: BoardTask, row: BoardRow | undefined) =>
  openTurn(value) !== null || (row?.review?.due ?? null) !== null;

const isShadow = (row: BoardRow | undefined) =>
  row?.shadowColumn !== undefined || row?.review?.roundRefusals?.includes('shadow') === true;

/**
 * Whether the operator has the ball. The column alone never tells: core keeps a request they took
 * over where it was until the stop is confirmed or a blind source recovers. In Author and Approved
 * it waits for the author only by a verdict of ours; without the row that is taken as given.
 */
const operatorHolds = (value: BoardTask, row: BoardRow | undefined) =>
  isYours(value) &&
  (!['author', 'approved'].includes(atColumn(value)) || row?.review?.verdict === null);

/** A draft the agent would review and that no round runs on: the author has the ball. */
const isPausedDraft = (value: BoardTask, row: BoardRow | undefined) =>
  row !== undefined &&
  requestPr(row)?.draft === true &&
  atColumn(value) === 'agent-review' &&
  !isYours(value) &&
  !isRunning(value);

function stateText(value: BoardTask, row: BoardRow | undefined): string {
  const { doneReason, cancelling, membership } = value.task;
  const column = atColumn(value);
  if (doneReason !== undefined || column === 'done') {
    // A request can stay in Done past a reopen, as when a dev task holds the pull request.
    if (
      membership !== 'archived' &&
      doneReason !== undefined &&
      ENDED.has(doneReason) &&
      endedWords(value, row) === null
    )
      return 'in Done: the pull request is open';
    const reason = doneWords(value.task)?.words;
    return reason === undefined ? 'closed' : `closed: ${reason}`;
  }
  if (membership === 'archived') return 'archived';
  if (cancelling !== undefined) return 'taken over: cancelling the round';
  if (operatorHolds(value, row)) return 'taken over: you review on GitHub';
  const verdict = row?.review?.verdict ?? null;
  const changes = verdict?.state === 'changes_requested';
  if (column === 'agent-review') {
    if (isPausedDraft(value, row)) return 'waiting for the author to mark it ready';
    if (isRunning(value)) return 'a round is running';
    if (!isQueued(value, row)) return 'in Review: no round is due';
    return isShadow(row) ? 'tracked: no round in shadow mode' : 'queued for a round';
  }
  if (column !== 'author' && column !== 'approved') return `in ${column}`;
  const yours = isYours(value);
  if (yours && verdict?.by === 'operator') {
    if (column === 'approved') return 'you approved: waiting for the merge';
    if (changes) return 'you requested changes: waiting for the author';
  }
  const text = `${column === 'author' && changes ? 'changes requested: ' : ''}${STATES[column] ?? ''}`;
  return yours ? `${text} · taken over` : text;
}

function ballText(value: BoardTask, row: BoardRow): string {
  const { doneReason, membership } = value.task;
  const column = atColumn(value);
  if (doneReason !== undefined || column === 'done' || membership === 'archived') return 'nobody';
  if (operatorHolds(value, row)) {
    const login = row.review?.reviewer ?? null;
    return login === null ? 'you' : `you (${login})`;
  }
  const name = requestPr(row)?.author;
  const author = name === undefined ? 'the author' : `the author, ${name}`;
  if (isPausedDraft(value, row)) return `${author}: not ready for review`;
  if (column === 'author') return author;
  if (column === 'approved') return 'the author: waiting for the merge';
  if (isRunning(value)) return 'the agent reviewer';
  if (isShadow(row)) return 'nobody: the flow is in shadow mode';
  return isQueued(value, row) ? 'the agent reviewer' : 'nobody: no round is due';
}

function headText(head: string, review: NonNullable<BoardRow['review']>): string {
  if (!review.headMoved) return sha(head);
  return `${sha(head)} · ${
    review.verdict?.state === 'approved' ? 'newer than our approval' : 'moved since our review'
  }`;
}

/** The newest round somebody took, as the daemon gives it; Rounds lists the others too. */
function roundText(value: BoardTask, round: number | null): string {
  if (round !== null) return String(round);
  return rounds(value).length === 0 ? 'none yet' : 'none taken';
}

/** Our last verdict. A late one does not count on a request the operator owns; Rounds has it. */
function verdictText(value: BoardTask, verdict: NonNullable<BoardRow['review']>['verdict']) {
  if (verdict !== null)
    return `${verdictWords(verdict)}${verdict.by === 'operator' ? ' · your review' : ''}`;
  const late = rounds(value).findLast(
    ({ report }) => report?.late === true && report.verdict !== 'skipped',
  );
  return late === undefined
    ? 'none yet'
    : `none that counts: round ${String(late.number)} reported late`;
}

/** The row of a newest reported round GitHub shows no review of; the same words as in Rounds. */
function missingRow(value: BoardTask): WhyRow[] {
  const newest = rounds(value).findLast(({ report }) => report !== null);
  return newest?.report?.boardOnly === true ? [{ key: 'Review', value: MISSING }] : [];
}

/**
 * The Facts rows. Without the row's `review` only what `task.get` tells: the state, what the task
 * waits for unless it is archived, and a review missing on GitHub. A fact not read has no row.
 */
export function reviewFacts(value: BoardTask, row: BoardRow | undefined, now: number): WhyRow[] {
  const state = { key: 'State', value: stateText(value, row) };
  const review = row?.review;
  if (row === undefined || review === undefined)
    return [
      state,
      ...(value.why === undefined || value.task.membership === 'archived'
        ? []
        : whyRows(value, [], now)),
      ...missingRow(value),
    ];
  const pr = requestPr(row);
  const { requestedAt } = review;
  return [
    state,
    ...(pr?.state === 'open' && pr.draft ? [{ key: 'Draft', value: 'rounds paused' }] : []),
    { key: 'Round', value: roundText(value, review.round) },
    ...(pr ? [{ key: 'Head', value: headText(pr.headSha, review) }] : []),
    { key: 'Last verdict', value: verdictText(value, review.verdict) },
    ...missingRow(value),
    { key: 'Ball', value: ballText(value, row) },
    ...(requestedAt == null
      ? []
      : [
          {
            key: 'Requested',
            value: `${clock(requestedAt, now)}${review.due === 're_request' ? ' · re-requested since' : ''}`,
          },
        ]),
  ];
}

// ---- Rounds -----------------------------------------------------------------------------------

/** One entry of Rounds: a round of the agent, or a review of the operator's own. */
export interface RoundLine {
  key: string;
  title: string;
  /** The commit of its review, else the one the round started on. */
  head: string | null;
  /** What happens now, beside a dot. */
  live: { tone: 'working' | 'warn'; hollow: boolean; text: string } | null;
  chip: { tone: ChipTone; text: string } | null;
  /** Plain words after the verdict: the findings, how the round ended, that its report is late. */
  words: string[];
  /** Reviews on GitHub, http(s) only. */
  links: string[];
  /** GitHub shows no review of the report. */
  missing: string | null;
  note: string | null;
  /** The times, who started the round, and its commit when the review is on another one. */
  sub: string;
}

/** Findings as the reviewer counts them: P1 and P2 block, P3 does not. */
function findingsText({ p1, p2, p3 }: Pick<Report, 'p1' | 'p2' | 'p3'>): string {
  const blockers = p1 + p2;
  const levels = [p1 > 0 ? `${String(p1)} P1` : '', p2 > 0 ? `${String(p2)} P2` : ''];
  const parts = [
    blockers > 0
      ? `${String(blockers)} ${blockers === 1 ? 'blocker' : 'blockers'}: ${levels.filter(Boolean).join(', ')}`
      : '',
    p3 > 0 ? `${String(p3)} P3` : '',
  ];
  return parts.filter(Boolean).join(' · ') || 'no findings';
}

const VERDICT_CHIPS: Readonly<Record<Report['verdict'], { tone: ChipTone; text: string }>> = {
  approve: { tone: 'ready', text: 'approved' },
  request_changes: { tone: 'default', text: 'changes requested' },
  skipped: { tone: 'default', text: 'skipped: trivial change' },
};
const OWN_CHIPS: Readonly<Record<OwnReview['state'], { tone: ChipTone; text: string }>> = {
  approved: VERDICT_CHIPS.approve,
  changes_requested: VERDICT_CHIPS.request_changes,
  dismissed: { tone: 'default', text: 'review dismissed' },
};
const STARTERS: Readonly<Record<NonNullable<Round['startedBy']>, string>> = {
  request: 'request',
  re_request: 're-request',
  new_commit: 'new commit',
  operator: 'operator',
};
/** How a round with no report ended. */
const ENDINGS: Readonly<Record<NonNullable<Round['outcome']>, string>> = {
  submitted: 'submitted without a report',
  cancelled: 'cancelled by take-over · no verdict',
  moved: 'ended without a verdict',
  returned: 'ended without a verdict',
  corrected: 'ended without a verdict',
  rerouted: 'ended without a verdict',
  mode_changed: 'ended: the flow mode changed · no verdict',
  archived: 'ended: the task was archived · no verdict',
};

const safe = (url: string | null | undefined) => {
  const href = url == null ? null : safeExternalUrl(url);
  return href === null ? [] : [href];
};

function liveText(round: Round, value: BoardTask): RoundLine['live'] {
  if (round.outcome === null) {
    if (!isRunning(value)) return null;
    return round.unreported === undefined
      ? { tone: 'working', hollow: false, text: 'running' }
      : { tone: 'warn', hollow: false, text: 'not submitted to the board' };
  }
  return round.outcome === 'cancelled' && round.turn === value.task.cancelling
    ? { tone: 'warn', hollow: true, text: 'cancelling the round…' }
    : null;
}

/**
 * `text` says the verdict was posted, so it needs the review on GitHub, as the link does. `yet` is
 * said only while a poll may still find the review.
 */
function reportWords(
  { verdict, late, text, postedAt, boardOnly, ...counts }: Report,
  outcome: Round['outcome'],
  prEnded: boolean,
) {
  const shown = postedAt !== undefined;
  const stored = outcome === 'cancelled' && shown ? text : late ? 'reported late' : undefined;
  const skipped = verdict === 'skipped';
  return [
    ...(skipped ? [] : [findingsText(counts)]),
    ...(stored === undefined ? [] : [stored]),
    ...(skipped || shown || boardOnly === true
      ? []
      : [prEnded ? 'not seen on GitHub' : 'not seen on GitHub yet']),
  ];
}

function roundLine(round: Round, value: BoardTask, now: number): RoundLine {
  const { report, outcome, unreported } = round;
  const live = liveText(round, value);
  const words =
    report !== null
      ? reportWords(report, outcome, endedWords(value, undefined) !== null)
      : live !== null
        ? []
        : [outcome === null ? 'not taken yet' : ENDINGS[outcome]];
  // The commit of the review the line is about; the one the round started on only until there is one.
  const head = report?.sha ?? unreported?.head ?? round.head;
  const from = round.head === null || round.head === head ? '' : ` on ${sha(round.head)}`;
  const missing = report?.boardOnly === true ? MISSING : null;
  const by = round.startedBy === null ? '' : ` by ${STARTERS[round.startedBy]}`;
  const started = by + from === '' ? '' : ` · started${by}${from}`;
  const ended = round.endedAt === null ? '…' : clock(round.endedAt, now);
  return {
    key: round.turn,
    title: `Round ${String(round.number)}`,
    head: head === null ? null : sha(head),
    live,
    chip: report && VERDICT_CHIPS[report.verdict],
    words,
    links: [
      ...safe(unreported?.url),
      ...(report === null || report.verdict === 'skipped' || report.postedAt === undefined
        ? []
        : safe(report.url)),
    ],
    missing,
    note: report?.note ?? null,
    sub: `${clock(round.startedAt, now)} – ${ended}${started}`,
  };
}

/**
 * The rounds of the agent and the operator's own reviews as one list, newest first: a round by its
 * start, a review by its time. An own review has no number and no counts.
 */
export function roundLines(value: BoardTask, now: number): RoundLine[] {
  const agent = rounds(value).map((round) => ({
    at: Date.parse(round.startedAt),
    line: roundLine(round, value, now),
  }));
  const own = (value.ownReviews ?? []).map((review, index) => ({
    at: Date.parse(review.at),
    line: {
      key: `own-${String(index)}`,
      title: 'Your review',
      head: sha(review.head),
      live: null,
      chip: OWN_CHIPS[review.state],
      words: [],
      links: safe(review.url),
      missing: null,
      note: null,
      sub: `${clock(review.at, now)} · read from GitHub`,
    },
  }));
  // Stable over the reversed list: of two rounds that start together the higher number is first.
  return [...agent, ...own]
    .reverse()
    .sort((a, b) => b.at - a.at)
    .map(({ line }) => line);
}

// ---- Notices ----------------------------------------------------------------------------------

/** The detail under "Cancelling the round…"; null while no round is being cancelled. */
export function cancellingNotice(value: BoardTask, now: number): string | null {
  const turn = value.task.cancelling;
  if (turn === undefined) return null;
  const at = rounds(value).find((round) => round.turn === turn)?.endedAt ?? null;
  return `${at === null ? '' : `You took over at ${clock(at, now)}. `}Waiting for the reviewer to confirm the stop; until then its verdict can still go out, and no action is open.`;
}

/**
 * The detail under "The verdict went out before the stop", and the review it names; null unless
 * the request is still yours, the newest round is cancelled and confirmed stopped, GitHub shows the
 * review of its late verdict, and no review of your own is later than that review.
 */
export function lateNotice(
  value: BoardTask,
  row: BoardRow | undefined,
  now: number,
): { text: string; href: string | null } | null {
  const round = rounds(value).at(-1);
  const report = round?.report ?? null;
  if (
    !isYours(value) ||
    value.task.cancelling !== undefined ||
    round?.outcome !== 'cancelled' ||
    report?.text === undefined ||
    report.verdict === 'skipped' ||
    report.postedAt === undefined
  )
    return null;
  const posted = report.postedAt;
  if ((value.ownReviews ?? []).some(({ at }) => Date.parse(at) > Date.parse(posted))) return null;
  const login = row?.review?.reviewer ?? null;
  return {
    text: `Round ${String(round.number)} posted "${VERDICT_CHIPS[report.verdict].text}" to GitHub${login === null ? '' : ` as ${login}`} at ${clock(posted, now)}, before the stop reached the reviewer. The pull request is still yours.`,
    href: safe(report.url)[0] ?? null,
  };
}

// ---- Actions ----------------------------------------------------------------------------------

const ARCHIVED = 'This task is archived.';
const CANCELLING = 'Wait until the round is cancelled.';
const closedText = (reason: string) => `Closed: ${reason}. Nothing to do here.`;

const endedText = (value: BoardTask, row: BoardRow | undefined) => {
  const words = endedWords(value, row);
  return words === null ? null : closedText(words);
};

const REFUSALS: Readonly<Record<Exclude<RoundRefusal, 'pr_ended'>, string>> = {
  cancelling: CANCELLING,
  shadow: 'Shadow mode: the agent does not review, so no round starts.',
  source_unreadable: 'The request source is unreadable: rounds are paused.',
  facts_unread: 'The board has not read the pull request yet. Try again after its next poll.',
  draft: 'Draft: rounds paused. New round opens when the pull request is ready for review.',
  no_orchestrator: 'No orchestrator is bound to Review, so no session takes a round.',
  dev_task: 'A dev task holds this pull request. Unlink it there first.',
};

const present = (reasons: readonly (string | null)[]) =>
  reasons.filter((reason) => reason !== null);

/**
 * Every reason each action is off, none when it is open. New round repeats what the daemon would
 * refuse (`roundRefusals`); without it, as for Take over, only what `task.get` and the pull
 * request's state tell, and the daemon's refusal shows in the form.
 */
export function actionHints(
  value: BoardTask,
  row: BoardRow | undefined,
): { take: string[]; round: string[]; yours: boolean } {
  const { cancelling, membership } = value.task;
  const archived = membership === 'archived' ? ARCHIVED : null;
  const stopping = cancelling === undefined ? null : CANCELLING;
  const yours = isYours(value);
  const refusals = row?.review?.roundRefusals;
  return {
    yours,
    round: present([
      archived,
      ...(refusals === undefined
        ? [stopping, endedText(value, row)]
        : refusals.map((reason) =>
            reason === 'pr_ended'
              ? (endedText(value, row) ?? closedText('closed'))
              : REFUSALS[reason],
          )),
    ]),
    take: present([
      archived,
      stopping,
      endedText(value, row),
      yours ? 'This request is already yours.' : null,
    ]),
  };
}

/** A piece of a form text: plain words, or a commit or login that stands out. */
export type TextPart = string | { kind: 'sha' | 'login'; text: string };

/** Why a take-over leaves an open request in Done; null when nothing does, or the PR ended. */
export function heldInDone(row: BoardRow | undefined): string | null {
  const refusals = row?.review?.roundRefusals ?? [];
  return refusals.includes('dev_task') && !refusals.includes('pr_ended')
    ? 'A dev task holds this pull request, so the request stays in Done until it is unlinked there.'
    : null;
}

/** A text with the sentence that follows it, when there is one. */
export const sentences = (...parts: (string | null)[]) => present(parts).join(' ');

/** The Take over form: its label, what it does, and its button. */
export const takeOverForm = (value: BoardTask, row: BoardRow | undefined) => ({
  label: `Take over ${shortKey(value.task.key)}: reason`,
  note: sentences(
    isRunning(value) ? 'The running round is cancelled.' : null,
    'The agent starts no more rounds on this pull request: the review is yours. Nothing is posted to GitHub.',
    heldInDone(row),
  ),
  go: 'Take over',
});

/** A confirmed `review.round`: its answer, and whether its turn was open before the request. */
export interface RoundAnswer {
  turn: string;
  queued: boolean;
  already: boolean;
}

/**
 * What a confirmed New round says, from the turn of the answer alone: a replayed answer is about
 * its own round, whatever the form would ask for now. A queued round comes after that turn. Past
 * tense: the line stays while the live facts move on.
 */
export function roundAnswerText(value: BoardTask, { turn, queued, already }: RoundAnswer): string {
  const number = rounds(value).find((round) => round.turn === turn)?.number;
  const name = number === undefined ? 'The round' : `Round ${String(number + (queued ? 1 : 0))}`;
  return `${name} was ${queued ? 'queued' : already ? 'already requested' : 'requested'}.`;
}

/**
 * The New round form: what it does and its button. On a request the operator owns, in Done too, the
 * round hands it back to the agent.
 */
export function newRoundForm(
  value: BoardTask,
  row: BoardRow | undefined,
): { note: TextPart[]; go: string } {
  const open = openTurn(value);
  const untaken =
    open?.taken === null ? rounds(value).find(({ turn }) => turn === open.id) : undefined;
  const number = untaken?.number ?? rounds(value).length + 1;
  const round = `round ${String(number)}`;
  const pr = row && requestPr(row);
  const follow = (row ?? value.task).reviewPr;
  const head = (lead: string): TextPart[] => [
    ...(pr ? [lead, { kind: 'sha' as const, text: sha(pr.headSha) }] : ['the current head']),
    // The view is named after the key, so another pull request is named with its head.
    ...(follow === undefined ? [] : [` of ${follow}`]),
  ];
  const login = row?.review?.reviewer ?? null;
  const verdict: TextPart[] = [
    ' The reviewer posts its verdict to GitHub',
    ...(login === null ? [] : [' as ', { kind: 'login' as const, text: login }]),
    '.',
  ];
  if (value.task.reviewOwner === 'operator')
    return {
      note: [
        'Hands this pull request back to the agent and starts a round on ',
        ...head(''),
        '.',
        ...verdict,
      ],
      go: `Hand back and start ${round}`,
    };
  if (untaken !== undefined)
    return {
      note: [
        `Round ${String(number)} already waits for the reviewer; asking again changes nothing.`,
      ],
      go: `Round ${String(number)} already waits`,
    };
  if (isRunning(value))
    return {
      note: [`Queues ${round} behind the running one.`, ...verdict],
      go: `Queue ${round}`,
    };
  return {
    note: [`Starts ${round} on `, ...head('head '), ' now, without a re-request.', ...verdict],
    go: `Start ${round}`,
  };
}
