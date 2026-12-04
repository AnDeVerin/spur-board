import { describe, expect, it } from 'vitest';
import type { ColumnsState } from '../src/board/columns-data.ts';
import { isBlind } from '../src/board/model.ts';
import {
  cardMarks,
  doneWords,
  executorLine,
  isFrozen,
  reviewColumns,
  reviewFigures,
} from '../src/board/reviews.ts';
import { row, source, status } from './board-fixtures.ts';
import { browserOperations } from '@spur-board/contracts/browser';
import {
  ago,
  NOW,
  own,
  parsedColumns,
  parsedRows,
  request,
  reviewsColumns,
  roundTurn,
  shadowed,
  verdict,
  type RequestRow,
} from './reviews-fixtures.ts';

const parsed = (task: RequestRow) => {
  const [first] = parsedRows([task]);
  if (!first) throw new Error('no row');
  return first;
};
const marks = (task: RequestRow) => cardMarks(parsed(task), NOW);
const texts = (task: RequestRow) => marks(task).chips.map(({ text }) => text);

describe('reviewFigures', () => {
  const draft = { pr: { draft: true } };
  it.each([
    ['a request in Review', request(1, 'agent-review'), [1, 0]],
    ['a request in Yours', request(1, 'yours'), [1, 0]],
    ['a request in Author', request(1, 'author'), [0, 1]],
    ['an approved request', request(1, 'approved'), [0, 0]],
    ['a done request', request(1, 'done', { row: { doneReason: 'merged' } }), [0, 0]],
    ['a draft in Review', request(1, 'agent-review', draft), [0, 0]],
    ['a draft in Yours', request(1, 'yours', draft), [0, 0]],
    ['a draft in Author', request(1, 'author', draft), [0, 0]],
    ['a dev task', row('ex/repo#1', 'dev'), [0, 0]],
  ])('%s, the same in on and shadow mode', (_name, task, [us, author]) => {
    expect(reviewFigures(parsedRows([task]))).toEqual({ us, author });
    if (task.column !== 'dev')
      expect(reviewFigures(parsedRows([shadowed(task)]))).toEqual({ us, author });
  });

  it('counts a request whose facts and review an older daemon leaves out', () => {
    const bare = row('ex/repo#1', 'agent-review', { ticket: null });
    expect(reviewFigures(parsedRows([bare]))).toEqual({ us: 1, author: 0 });
  });
});

describe('cardMarks', () => {
  const p3 = { findings: { p1: 0, p2: 0, p3: 3 } };
  const blocking = { findings: { p1: 1, p2: 1, p3: 4 } };
  // Each row: the request, the chips as `tone text`, the rail.
  it.each<[string, RequestRow, string[], string]>([
    ['nothing due', request(1, 'agent-review'), [], 'none'],
    [
      'a round runs',
      request(1, 'agent-review', { row: { turn: roundTurn('ex/repo#1') } }),
      [],
      'working',
    ],
    [
      'an untaken turn is no running round',
      request(1, 'agent-review', {
        row: { turn: { ...roundTurn('ex/repo#1'), taken: null } },
        review: { due: 'request' },
      }),
      ['ghost queued'],
      'none',
    ],
    [
      'the owner is the operator, in Author',
      request(1, 'author', { review: { owner: 'operator' } }),
      ['you yours'],
      'none',
    ],
    [
      'the owner is the operator, in Yours',
      request(1, 'yours', { review: { owner: 'operator', due: 'request' } }),
      [],
      'none',
    ],
    [
      'a new commit after our approval',
      request(1, 'agent-review', {
        review: { due: 'new_commit', headMoved: true, verdict: verdict('approved') },
      }),
      ['warn new commit after approval', 'ready approved'],
      'attention',
    ],
    [
      'a new commit after a request for changes',
      request(1, 'agent-review', {
        review: { due: 'new_commit', verdict: verdict('changes_requested') },
      }),
      ['ghost queued', 'default changes requested'],
      'none',
    ],
    [
      'a new commit after a dismissed review',
      request(1, 'agent-review', {
        review: { due: 'new_commit', verdict: verdict('dismissed', blocking) },
      }),
      ['ghost queued', 'default review dismissed'],
      'none',
    ],
    [
      'a due round waits too long',
      request(1, 'agent-review', { review: { due: 'request', waitsSince: ago(45) } }),
      ['warn waits 45m'],
      'attention',
    ],
    [
      'a re-request waits too long',
      request(1, 'agent-review', { review: { due: 're_request', waitsSince: ago(90) } }),
      ['warn waits 1h 30m', 'default re-requested'],
      'attention',
    ],
    [
      'a re-request',
      request(1, 'agent-review', { review: { due: 're_request' } }),
      ['default re-requested'],
      'none',
    ],
    [
      'a draft in Review',
      request(1, 'agent-review', { pr: { draft: true }, review: { due: 'request' } }),
      ['ghost draft'],
      'none',
    ],
    [
      'a draft whose round runs',
      request(1, 'agent-review', {
        pr: { draft: true },
        row: { turn: roundTurn('ex/repo#1') },
      }),
      ['ghost draft'],
      'working',
    ],
    [
      'a draft with a new commit after our approval',
      request(1, 'agent-review', {
        pr: { draft: true },
        review: { due: 'new_commit', headMoved: true, verdict: verdict('approved') },
      }),
      ['ghost draft', 'ready approved', 'ghost head moved'],
      'none',
    ],
    [
      'queued in shadow mode',
      shadowed(request(1, 'agent-review', { review: { due: 'request' } })),
      [],
      'none',
    ],
    [
      'changes requested, with P1 and P2',
      request(1, 'author', { review: { verdict: verdict('changes_requested', blocking) } }),
      ['default changes requested · 1 P1 · 1 P2'],
      'none',
    ],
    [
      'approved',
      request(1, 'approved', { review: { verdict: verdict('approved') } }),
      ['ready approved'],
      'none',
    ],
    [
      'approved with P3',
      request(1, 'approved', { review: { verdict: verdict('approved', p3) } }),
      ['ready approved · 3 P3'],
      'none',
    ],
    [
      "the operator's request for changes on an agent-owned request",
      request(1, 'author', { review: { verdict: own('changes_requested') } }),
      ['default changes requested · Your review'],
      'none',
    ],
    [
      "the operator's approval on an agent-owned request",
      request(1, 'approved', { review: { verdict: own('approved') } }),
      ['ready approved · Your review'],
      'none',
    ],
    [
      "the operator's verdict on a taken-over request",
      request(1, 'author', { review: { owner: 'operator', verdict: own('changes_requested') } }),
      ['you yours', 'default changes requested'],
      'none',
    ],
    [
      "the operator's dismissed review on an agent-owned request",
      request(1, 'author', { review: { verdict: own('dismissed') } }),
      ['default review dismissed · Your review'],
      'none',
    ],
    [
      "the operator's dismissed review on a taken-over request",
      request(1, 'author', { review: { owner: 'operator', verdict: own('dismissed') } }),
      ['you yours', 'default review dismissed'],
      'none',
    ],
    [
      'a verdict GitHub does not show',
      request(1, 'author', {
        review: { verdict: verdict('changes_requested', { ...blocking, boardOnly: true }) },
      }),
      ['warn changes requested · 1 P1 · 1 P2 · board only'],
      'attention',
    ],
    [
      'the head moved, in Author',
      request(1, 'author', {
        review: { headMoved: true, verdict: verdict('changes_requested') },
      }),
      ['default changes requested', 'ghost head moved'],
      'none',
    ],
    [
      'the head moved, in Review',
      request(1, 'agent-review', {
        review: { due: 're_request', headMoved: true, verdict: verdict('changes_requested') },
      }),
      ['default re-requested', 'default changes requested'],
      'none',
    ],
    [
      'the head moved after a request for changes, while a round runs',
      request(1, 'agent-review', {
        row: { turn: roundTurn('ex/repo#1') },
        review: { headMoved: true, verdict: verdict('changes_requested') },
      }),
      ['default changes requested'],
      'working',
    ],
    [
      'the head moved after our approval, while a round runs',
      request(1, 'agent-review', {
        row: { turn: roundTurn('ex/repo#1') },
        review: { headMoved: true, verdict: verdict('approved') },
      }),
      ['ready approved', 'ghost head moved'],
      'working',
    ],
    [
      'a round the operator asked for after our approval on the head',
      request(1, 'agent-review', { review: { due: 'operator', verdict: verdict('approved') } }),
      ['ghost queued', 'ready approved'],
      'none',
    ],
    [
      'a round the operator asked for waits too long',
      request(1, 'agent-review', { review: { due: 'operator', waitsSince: ago(45) } }),
      ['warn waits 45m'],
      'attention',
    ],
    [
      'taken over while its round ran, the stop not confirmed',
      request(1, 'agent-review', {
        row: { reviewOwner: 'operator', cancelling: 'T9' },
        review: { owner: 'operator', round: 1 },
      }),
      ['you yours'],
      'attention',
    ],
    [
      'the head moved after our approval, re-requested',
      request(1, 'agent-review', {
        review: { due: 're_request', headMoved: true, verdict: verdict('approved') },
      }),
      ['default re-requested', 'ready approved', 'ghost head moved'],
      'none',
    ],
    [
      'the head moved after our approval, in Yours',
      request(1, 'yours', {
        review: { owner: 'operator', due: 're_request', headMoved: true, verdict: own('approved') },
      }),
      ['default re-requested', 'ready approved', 'ghost head moved'],
      'none',
    ],
    [
      'a new commit after our approval waits too long: no second chip for the head',
      request(1, 'agent-review', {
        review: {
          due: 'new_commit',
          waitsSince: ago(45),
          headMoved: true,
          verdict: verdict('approved'),
        },
      }),
      ['warn new commit after approval', 'warn waits 45m', 'ready approved'],
      'attention',
    ],
  ])('%s', (_name, task, chips, rail) => {
    const { chips: shown, rail: drawn, running } = marks(task);
    expect(shown.map(({ tone, text }) => `${tone} ${text}`)).toEqual(chips);
    expect(drawn).toBe(rail);
    expect(running).toBe(rail === 'working');
  });

  it.each([
    ['agent-review', true],
    ['yours', true],
    ['author', false],
    ['approved', false],
  ])('a draft in %s gets no round until ready: %s', (column, paused) => {
    const task = request(1, column, { pr: { draft: true } });
    expect(texts(task)).toContain('draft');
    expect(marks(task).paused).toBe(paused);
    expect(marks(request(1, column)).paused).toBe(false);
  });

  it.each([
    ['author', verdict('changes_requested'), 'New commits since our request for changes'],
    ['approved', verdict('approved'), 'New commits since our approval'],
    ['author', verdict('dismissed'), 'New commits since our review'],
  ])('head moved in %s names the verdict in its tooltip', (column, latest, start) => {
    const { chips } = marks(request(1, column, { review: { headMoved: true, verdict: latest } }));
    expect(chips.find(({ text }) => text === 'head moved')?.title).toBe(
      `${start}; no new round yet`,
    );
  });

  it('head moved tells in its tooltip that a round runs, and on a draft that none does', () => {
    const title = (extra: Parameters<typeof request>[2]) =>
      marks(
        request(1, 'agent-review', {
          ...extra,
          review: { headMoved: true, verdict: verdict('approved') },
        }),
      ).chips.find(({ text }) => text === 'head moved')?.title;
    expect(title({ row: { turn: roundTurn('ex/repo#1') } })).toBe(
      'New commits since our approval; a round is running',
    );
    expect(title({ pr: { draft: true } })).toBe('New commits since our approval; no new round yet');
  });

  it('tells whose verdict it is in the tooltip, and repeats the board-only cause', () => {
    const chip = (latest: unknown) =>
      marks(request(1, 'author', { review: { verdict: latest } })).chips[0];
    expect(chip(verdict('approved'))?.title).toBe('Our last verdict');
    expect(chip(own('approved'))?.title).toBe('Your review on GitHub');
    expect(chip(verdict('dismissed'))?.title).toBe('Our last review was dismissed on GitHub');
    expect(chip(own('dismissed'))?.title).toBe('Your review was dismissed on GitHub');
    const missing = chip(verdict('approved', { boardOnly: true }));
    expect(missing?.title).toBe('GitHub shows no such review');
    expect(missing?.note).toBe('GitHub shows no such review');
  });

  it('a cancellation in flight is marked until the fact is gone, and pauses no draft', () => {
    const task = (cancelling?: string) =>
      marks(request(1, 'yours', { pr: { draft: true }, row: { cancelling } }));
    expect(task('T9')).toMatchObject({ cancelling: true, rail: 'attention', paused: false });
    expect(task()).toMatchObject({ cancelling: false, rail: 'none', paused: true });
  });

  it('a row without `review` keeps its draft mark', () => {
    const task = request(1, 'author', { pr: { draft: true }, row: { review: undefined } });
    expect(texts(task)).toEqual(['draft']);
  });
});

describe('done words', () => {
  it.each([
    ['merged', 'merged', false],
    ['closed', 'closed', false],
    ['request_withdrawn', 'request withdrawn', false],
    ['skipped', 'skipped: trivial change', false],
    ['merged_before_review', 'merged before review', true],
  ])('%s reads %s', (doneReason, words, loud) => {
    expect(doneWords(parsed(request(1, 'done', { row: { doneReason } })))).toMatchObject({
      words,
      loud,
    });
  });
  it('no reason, no words', () => {
    expect(doneWords({})).toBeUndefined();
  });
});

describe('reviewColumns', () => {
  const state = (extra: Partial<ColumnsState> = {}): ColumnsState => ({
    project: 'a',
    value: parsedColumns(),
    help: undefined,
    ...extra,
  });
  const order = (rows: RequestRow[], id: string, value = parsedColumns()) => {
    const columns = reviewColumns(state({ value }), 'a', parsedRows(rows));
    if (typeof columns === 'string') throw new Error(columns);
    return columns.find((column) => column.id === id)?.rows.map(({ key }) => key.split('#')[1]);
  };

  it('sorts longest first, drafts last in Review whatever their age', () => {
    const at = (number: number, minutes: number, draft = false, column = 'agent-review') =>
      request(number, column, { pr: { draft }, review: { enteredAt: ago(minutes) } });
    expect(order([at(1, 5), at(2, 900, true), at(3, 60), at(4, 10, true)], 'agent-review')).toEqual(
      ['3', '1', '2', '4'],
    );
    // Only where the descriptor says so.
    expect(order([at(1, 5, false, 'yours'), at(2, 900, true, 'yours')], 'yours')).toEqual([
      '2',
      '1',
    ]);
  });

  it('sorts drafts last in Author by its descriptor, keeping the order inside each group', () => {
    const at = (number: number, minutes: number, draft = false) =>
      request(number, 'author', { pr: { draft }, review: { enteredAt: ago(minutes) } });
    const rows = [at(1, 5, true), at(2, 900), at(3, 60, true), at(4, 10), at(5, 600, true)];
    expect(order(rows, 'author')).toEqual(['2', '4', '5', '3', '1']);
    // A descriptor without the flag keeps the drafts in time order.
    const off = reviewsColumns().map((column) => ({ ...column, draftsLast: false }));
    expect(order(rows, 'author', parsedColumns(off))).toEqual(['2', '5', '3', '4', '1']);
  });

  it('sorts Done newest first, a row with no time last', () => {
    const at = (number: number, minutes: number) =>
      request(number, 'done', { review: { enteredAt: ago(minutes) } });
    const untimed = request(9, 'done', { row: { review: undefined } });
    expect(order([untimed, at(1, 90), at(2, 5)], 'done')).toEqual(['2', '1', '9']);
  });

  it('puts a shadow row in its shadow column', () => {
    expect(order([shadowed(request(1, 'approved'))], 'approved')).toEqual(['1']);
    expect(order([shadowed(request(1, 'approved'))], 'agent-review')).toEqual([]);
  });

  it.each<[string, ColumnsState | undefined, string]>([
    ['no answer yet', undefined, 'pending'],
    ['an answer for another project', state({ project: 'b' }), 'pending'],
    ['a column help opened first', state({ value: undefined, help: 'loading' }), 'pending'],
    ['a failed read', state({ value: undefined }), 'failed'],
    ['an answer without the flow', state({ value: { projects: [] } }), 'failed'],
  ])('%s', (_name, columns, result) => {
    expect(reviewColumns(columns, 'a', [])).toBe(result);
  });

  it.each([
    ['stand-qa', 'the agent reviews'],
    [null, 'no orchestrator bound'],
  ])('executor words with orchestrator %s', (orchestrator, first) => {
    const columns = reviewColumns(
      state({ value: parsedColumns(reviewsColumns(orchestrator)) }),
      'a',
      [],
    );
    if (typeof columns === 'string') throw new Error(columns);
    expect(columns.map((column) => executorLine(column))).toEqual([
      { words: first, icon: 'agent' },
      { words: 'you review; the agent does not start', icon: 'person' },
      { words: 'the author answers', icon: 'person' },
      { words: 'waits for the merge', icon: 'merge' },
      { words: 'closed, with the reason', icon: 'check' },
    ]);
    const [column] = columns;
    if (!column) throw new Error('no column');
    // A column the web does not know, run by nobody, reads its described sentence.
    expect(
      executorLine({
        ...column,
        id: 'dev',
        executor: { kind: 'none', project: null, text: 'Nobody acts.' },
      }),
    ).toEqual({ words: 'Nobody acts.', icon: undefined });
  });
});

describe('isFrozen', () => {
  const task = parsed(request(1, 'agent-review'));
  const sources = (list: unknown[]) =>
    browserOperations['status.get'].output.parse(status([], list)).sources;
  it.each([
    ['blind', 'github:a:ex/repo', { blindReason: 'auth' }, true],
    ['stale', 'github:a:ex/repo', { stale: true }, true],
    ['warming up', 'github:a:ex/repo', { stale: true, warmingUp: true }, false],
    ['healthy', 'github:a:ex/repo', {}, false],
    ["another repo's", 'github:a:ex/other', { blindReason: 'auth' }, false],
    ['Spur', 'spur', { blindReason: 'auth' }, false],
  ])('%s source: %s %j', (_name, id, extra, frozen) => {
    const list = sources([source(id, extra)]);
    expect(isFrozen(task, list)).toBe(frozen);
    if (frozen) expect(list.every(isBlind)).toBe(true);
  });
});
