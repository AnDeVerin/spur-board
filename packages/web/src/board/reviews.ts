// The Reviews board as data: its rows, header figures, columns and card marks, before any markup.
import { prSourceId } from '@spur-board/contracts/browser';
import type { ChipTone, IconName } from '../ds/index.ts';
import { age, holdSince } from './card.ts';
import type { BoardColumns, ColumnsState } from './columns-data.ts';
import { isBlind, isDevColumn, isReviewsTask, type BoardRow, type BoardSource } from './model.ts';

type DescribedFlow = NonNullable<BoardColumns['projects'][number]['flows']>[number];
type DescribedColumn = DescribedFlow['columns'][number];
type Verdict = NonNullable<NonNullable<BoardRow['review']>['verdict']>;

/**
 * Whether the row is on the Reviews board; every other row is on Dev. A row without `flow` from an
 * older daemon is told by its column.
 */
export const isReviewRow = (row: BoardRow): boolean =>
  isReviewsTask(row) || !isDevColumn(row.column);

/** The column the task is worked in: the shadow one in shadow mode. */
export const workedColumn = (row: BoardRow) => row.shadowColumn ?? row.column;

/**
 * The pull request the task is worked on and a round runs on, as `<owner>/<repo>#<number>`: the one
 * of its key unless the daemon names another, such as a linked follow-up.
 */
export const requestRef = ({ key, reviewPr }: Pick<BoardRow, 'key' | 'reviewPr'>) =>
  reviewPr ?? key;
export const sameRef = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The facts of that pull request, never of another linked one; undefined before they are read. */
export const requestPr = (row: BoardRow) =>
  row.prs?.find(({ repo, number }) => sameRef(`${repo}#${String(number)}`, requestRef(row)));

export const isDraft = (row: BoardRow) => requestPr(row)?.draft === true;

/**
 * How many requests wait for us and for their authors. The line, the tab count and the cards all
 * read the same rows; a draft, an approved and a closed request are in neither figure.
 */
export function reviewFigures(rows: readonly BoardRow[]): { us: number; author: number } {
  const live = rows.filter((row) => isReviewRow(row) && !isDraft(row)).map(workedColumn);
  return {
    us: live.filter((column) => column === 'agent-review' || column === 'yours').length,
    author: live.filter((column) => column === 'author').length,
  };
}

/** When the task entered the column it is worked in; null when neither field tells. */
export const enteredAt = (row: BoardRow) => row.review?.enteredAt ?? row.columnEnteredAt;

/** Longest in the column first, drafts last where the column says so; Done newest first. */
function sorted(rows: readonly BoardRow[], column: DescribedColumn): BoardRow[] {
  const sign = column.id === 'done' ? -1 : 1;
  const last = (row: BoardRow) => Number(column.draftsLast && isDraft(row));
  const at = (row: BoardRow) => Date.parse(enteredAt(row) ?? '');
  return [...rows].sort((a, b) => {
    const drafts = last(a) - last(b);
    if (drafts !== 0) return drafts;
    const [first, second] = [at(a), at(b)];
    // A row with no time comes last, whatever the direction.
    if (Number.isNaN(first) || Number.isNaN(second))
      return Number(Number.isNaN(first)) - Number(Number.isNaN(second));
    return sign * (first - second);
  });
}

const NOBODY: Readonly<Record<string, { words: string; icon: IconName } | undefined>> = {
  author: { words: 'the author answers', icon: 'person' },
  approved: { words: 'waits for the merge', icon: 'merge' },
  done: { words: 'closed, with the reason', icon: 'check' },
};

/** The short executor line of a column; the described sentence is its tooltip. */
export function executorLine({ id, executor }: DescribedColumn): {
  words: string;
  icon: IconName | undefined;
} {
  switch (executor.kind) {
    case 'orchestrator':
      return {
        words: executor.project === null ? 'no orchestrator bound' : 'the agent reviews',
        icon: 'agent',
      };
    case 'operator':
      return { words: 'you review; the agent does not start', icon: 'person' };
    case 'none':
      return NOBODY[id] ?? { words: executor.text, icon: undefined };
  }
}

export interface ReviewColumn extends DescribedColumn {
  rows: BoardRow[];
}

/**
 * The columns of `project`'s reviews flow in `columns.describe` order, each with its sorted rows;
 * `pending` before the first answer for the project, `failed` once it settled without the flow.
 */
export function reviewColumns(
  columns: ColumnsState | undefined,
  project: string | undefined,
  rows: readonly BoardRow[],
): ReviewColumn[] | 'pending' | 'failed' {
  if (columns === undefined || columns.project !== project) return 'pending';
  // Opening a column help publishes the state before the first answer.
  if (columns.value === undefined) return columns.help === 'loading' ? 'pending' : 'failed';
  const flow = columns.value.projects
    .find(({ id }) => id === project)
    ?.flows?.find(({ id }) => id === 'reviews');
  if (flow === undefined) return 'failed';
  return flow.columns.map((column) => ({
    ...column,
    rows: sorted(
      rows.filter((row) => workedColumn(row) === column.id),
      column,
    ),
  }));
}

/** Whether the pull request source of the row's repo is blind, so its card shows older facts. */
export function isFrozen(row: BoardRow, sources: readonly BoardSource[]): boolean {
  const repo = requestPr(row)?.repo ?? requestRef(row).split('#')[0] ?? '';
  const id = prSourceId(row.project, repo);
  return sources.some((source) => source.source === id && isBlind(source));
}

interface RequestMark {
  tone: ChipTone;
  text: string;
  title?: string;
  /** Said to a screen reader after the text: what the tooltip adds to it. */
  note?: string;
}

export interface CardMarks {
  rail: 'attention' | 'working' | 'none';
  /** A round of ours runs now. */
  running: boolean;
  /** A round was cancelled and its reviewer is not confirmed stopped. */
  cancelling: boolean;
  chips: RequestMark[];
  /** A draft whose move is ours and that no round runs on: it gets none. */
  paused: boolean;
}

/** The findings of the given priorities that are not zero, such as `1 P1 · 1 P2`. */
const counts = (findings: Verdict['findings'], keys: readonly ('p1' | 'p2' | 'p3')[]) =>
  keys.flatMap((key) =>
    findings !== null && findings[key] > 0 ? [`${String(findings[key])} ${key.toUpperCase()}`] : [],
  );

/** A verdict in the compact form of a card: P1 and P2 block, an approval can carry P3 alone. */
export function verdictWords({ state, findings }: Pick<Verdict, 'state' | 'findings'>): string {
  if (state === 'dismissed') return 'review dismissed';
  const approved = state === 'approved';
  return [
    approved ? 'approved' : 'changes requested',
    ...counts(findings, approved ? ['p3'] : ['p1', 'p2']),
  ].join(' · ');
}

/** The latest verdict of ours. Only one GitHub does not show asks for attention. */
function verdictMark(verdict: Verdict, owner: 'agent' | 'operator'): RequestMark {
  const { state, by, boardOnly } = verdict;
  const words = verdictWords(verdict);
  // On a request the operator owns, the mark needs no word on whose review it is.
  const own = by === 'operator' && owner === 'agent';
  if (state === 'dismissed')
    return {
      tone: 'default',
      text: own ? `${words} · Your review` : words,
      title: `${own ? 'Your' : 'Our last'} review was dismissed on GitHub`,
    };
  const tone = state === 'approved' ? 'ready' : 'default';
  if (by === 'operator')
    return {
      tone,
      text: own ? `${words} · Your review` : words,
      title: 'Your review on GitHub',
    };
  if (!boardOnly) return { tone, text: words, title: 'Our last verdict' };
  const note = 'GitHub shows no such review';
  return { tone: 'warn', text: `${words} · board only`, title: note, note };
}

const HEAD_MOVED: Readonly<Record<Verdict['state'], string>> = {
  changes_requested: 'New commits since our request for changes',
  approved: 'New commits since our approval',
  dismissed: 'New commits since our review',
};

/**
 * The marks of a request in an open column. Only a hold, a new commit after our approval, a round
 * that waits too long, a verdict GitHub does not show and a cancellation in flight take the
 * attention tone and rail. A row from a daemon without `review` has only its turn, hold, draft and
 * cancellation.
 */
export function cardMarks(row: BoardRow, now: number | undefined): CardMarks {
  const { review } = row;
  const column = workedColumn(row);
  const draft = isDraft(row);
  const ours = column === 'agent-review' || column === 'yours';
  const running = row.turn?.column === 'agent-review' && row.turn.taken !== null;
  const cancelling = row.cancelling !== undefined;
  const verdict = review?.verdict ?? null;
  // A draft gets no round, so a new commit on it asks for nothing.
  const afterApproval = !draft && review?.due === 'new_commit' && verdict?.state === 'approved';
  const again = review?.due === 're_request';
  const waitsSince = review?.waitsSince ?? null;
  const chips: RequestMark[] = [];
  if (review?.owner === 'operator' && column !== 'yours')
    chips.push({
      tone: 'you',
      text: 'yours',
      title: 'You took this pull request over; the agent does not start',
    });
  // The Dev card's hold words, without its icon; a screen reader hears the text, then the note.
  if (row.hold !== undefined) {
    const since = holdSince(row.hold);
    chips.push({ tone: 'warn', text: 'on hold', title: `On hold ${since}`, note: since });
  }
  if (afterApproval)
    chips.push({
      tone: 'warn',
      text: 'new commit after approval',
      title: 'Our approval is on an older commit; a new round',
    });
  if (waitsSince !== null)
    chips.push({
      tone: 'warn',
      text: `waits ${age(waitsSince, now)}`,
      title: 'A round is due and has not started',
    });
  if (draft)
    chips.push({
      tone: 'ghost',
      text: 'draft',
      title: 'A draft gets no new round until it is ready',
    });
  else if (
    review?.owner === 'agent' &&
    review.due !== null &&
    row.shadowColumn === undefined &&
    // These already say why the request is queued.
    !(afterApproval || again || waitsSince !== null)
  )
    chips.push({ tone: 'ghost', text: 'queued' });
  if (again)
    chips.push({
      tone: 'default',
      text: 're-requested',
      title: 'The author asked for another round',
    });
  if (review && verdict) chips.push(verdictMark(verdict, review.owner));
  // An approval beside a newer head always says it is on an older commit, by one chip or the other.
  const onOlder =
    verdict?.state === 'approved' ? !afterApproval : column === 'author' || column === 'approved';
  if (review?.headMoved === true && onOlder)
    chips.push({
      tone: 'ghost',
      text: 'head moved',
      title: `${HEAD_MOVED[verdict?.state ?? 'dismissed']}; ${running ? 'a round is running' : 'no new round yet'}`,
    });
  const attention = cancelling || chips.some(({ tone }) => tone === 'warn');
  return {
    rail: attention ? 'attention' : running ? 'working' : 'none',
    running,
    cancelling,
    chips,
    paused: draft && ours && !running && !cancelling,
  };
}

/** Why a request is in Done, its icon, and whether it asks for attention. */
const DONE_WORDS: Readonly<
  Record<NonNullable<BoardRow['doneReason']>, { words: string; icon: IconName; loud: boolean }>
> = {
  merged: { words: 'merged', icon: 'merge', loud: false },
  closed: { words: 'closed', icon: 'x', loud: false },
  request_withdrawn: { words: 'request withdrawn', icon: 'back', loud: false },
  skipped: { words: 'skipped: trivial change', icon: 'check', loud: false },
  merged_before_review: { words: 'merged before review', icon: 'merge', loud: true },
};

/** The words of a Done row; undefined when the daemon gives no reason. */
export const doneWords = ({ doneReason }: Pick<BoardRow, 'doneReason'>) =>
  doneReason === undefined ? undefined : DONE_WORDS[doneReason];
