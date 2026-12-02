import { describe, expect, it } from 'vitest';
import { cardMarks } from '../src/board/reviews.ts';
import { ago, NOW, parsedRows, request, roundTurn, shadowed, verdict } from './reviews-fixtures.ts';

describe('a card never says two things that contradict each other', () => {
  const NOTE = 'no round until ready';
  const pick = <T>(...values: T[]) => values;
  /** Every card of the open columns whose facts core gives together, and some it does not. */
  const cards = [false, true].flatMap((draft) =>
    pick(null, 'changes_requested', 'approved', 'dismissed').flatMap((state) =>
      pick(false, ...(state === null ? [] : [true])).flatMap((headMoved) =>
        pick(false, ...(state === null || state === 'dismissed' ? [] : [true])).flatMap(
          (boardOnly) => {
            const facts = { headMoved, verdict: state && verdict(state, { boardOnly }) };
            const card = (column: string, more: Record<string, unknown> = {}, row = {}) =>
              request(1, column, { pr: { draft }, review: { ...facts, ...more }, row });
            const shown = ['author', 'approved'].flatMap((column) => [
              card(column),
              card(column, { owner: 'operator' }),
            ]);
            // A due round is the agent's in Review, the operator's in Yours.
            const dues = pick(null, 'request', 're_request', 'new_commit').flatMap((due) => [
              card('agent-review', { due }),
              card('yours', { owner: 'operator', due }),
            ]);
            // Only the agent's due round on a ready pull request waits, and never in shadow mode;
            // nor does the operator ask for a round on a draft or in shadow mode.
            const waits = draft
              ? []
              : [
                  card('agent-review', { due: 'operator' }),
                  ...pick('request', 're_request', 'new_commit', 'operator').map((due) =>
                    card('agent-review', { due, waitsSince: ago(45) }),
                  ),
                ];
            // A take-over of a running round closes its turn; the request stays in Review until
            // the stop is confirmed, with nothing due.
            const cancelling = card(
              'agent-review',
              { owner: 'operator' },
              { reviewOwner: 'operator', cancelling: 'T9' },
            );
            // A taken turn keeps the request in Review with nothing due, a draft included.
            const running = card('agent-review', {}, { turn: roundTurn('ex/repo#1') });
            const tracked = [...shown, ...dues];
            return [...tracked, ...tracked.map(shadowed), ...waits, running, cancelling];
          },
        ),
      ),
    ),
  );
  /** What each card says: its marks, their tooltips and the note beside `draft`. */
  const said = parsedRows(cards).map((task) => {
    const { running, chips, paused } = cardMarks(task, NOW);
    return [
      ...(running ? ['round running'] : []),
      ...chips.flatMap(({ text, title = '' }) => [text, title]),
      ...(paused ? [NOTE] : []),
    ];
  });
  const saying = (words: string) =>
    said.filter((card) => card.some((text) => text.includes(words)));

  it.each([
    ['round running', NOTE],
    ['round running', 'no new round yet'],
    ['round running', 'queued'],
    ['round running', 'waits '],
    ['a round is running', NOTE],
    ['draft', 'queued'],
    ['draft', 'waits '],
    ['draft', 'new commit after approval'],
    ['the agent does not start', 'queued'],
    ['the agent does not start', 'a round is running'],
    ['the agent does not start', 'round running'],
    ['the agent does not start', 'waits '],
    ['GitHub shows no such review', 'Our last verdict on GitHub'],
  ])('%s, and %s', (one, other) => {
    expect(saying(one)).not.toEqual([]);
    expect(saying(other)).not.toEqual([]);
    expect(saying(one).filter((card) => saying(other).includes(card))).toEqual([]);
  });
});
