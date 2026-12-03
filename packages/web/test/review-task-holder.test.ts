import { describe, expect, it } from 'vitest';
import { actionHints, reviewFacts } from '../src/board/review-task-model.ts';
import { cardMarks } from '../src/board/reviews.ts';
import {
  NOW,
  OPERATOR,
  parsedRequest as get,
  requestRow as row,
  verdict,
} from './reviews-fixtures.ts';

const facts = (value: ReturnType<typeof get>, task: ReturnType<typeof row>) =>
  Object.fromEntries(reviewFacts(value, task, NOW).map(({ key, value: text }) => [key, text]));

describe('who has a request, by owner, column, draft, cancellation and source', () => {
  // Core leaves a request you took over in its column until the stop is confirmed or the source
  // recovers, so the column alone never tells who has it.
  const HOLDERS: Record<string, Record<string, string>> = {
    agent: {
      'agent-review': 'the agent reviewer',
      author: 'the author, anna',
      approved: 'the author: waiting for the merge',
      done: 'nobody',
    },
    operator: {
      'agent-review': 'you (rev-login)',
      yours: 'you (rev-login)',
      author: 'the author, anna',
      approved: 'the author: waiting for the merge',
      done: 'nobody',
    },
  };
  const VERDICTS: Record<string, unknown> = {
    author: verdict('changes_requested'),
    approved: verdict('approved'),
  };
  const CASES = Object.entries(HOLDERS).flatMap(([owner, columns]) =>
    Object.entries(columns).flatMap(([column, ball]) =>
      [false, true].flatMap((draft) =>
        [false, true].flatMap((cancelling) =>
          // Only a take-over cancels a round. The task stays in Review until the stop is confirmed,
          // unless the pull request ended; closed and reopened meanwhile, it is in Yours or Author.
          cancelling && (owner === 'agent' || column === 'approved')
            ? []
            : [false, true].map((blind) => ({ owner, column, draft, cancelling, blind, ball })),
        ),
      ),
    ),
  );
  it.each(CASES)(
    '$owner, $column, draft $draft, cancelling $cancelling, blind $blind: the facts and the card agree',
    ({ owner, column, draft, cancelling, blind, ball }) => {
      const yours = owner === 'operator' && column !== 'done';
      const fields = {
        ...(owner === 'operator' ? OPERATOR : {}),
        ...(cancelling ? { cancelling: 'T1' } : {}),
        ...(column === 'done' ? { doneReason: 'merged' } : {}),
      };
      const task = row(column, {
        pr: { draft },
        review: {
          owner,
          due: owner === 'agent' && column === 'agent-review' ? 'request' : null,
          verdict: VERDICTS[column] ?? null,
          roundRefusals: blind ? ['source_unreadable'] : [],
        },
        row: fields,
      });
      const value = get(column, fields);
      const { State = '', Ball } = facts(value, task);
      const paused = draft && !yours && column === 'agent-review';
      expect(Ball).toBe(paused ? 'the author, anna: not ready for review' : ball);
      expect(State === 'waiting for the author to mark it ready').toBe(paused);
      expect(State.includes('taken over')).toBe(yours);
      expect(State.includes('cancelling')).toBe(cancelling && column !== 'done');
      expect(State.includes('no round is due')).toBe(false);
      expect(actionHints(value, task).yours).toBe(yours);
      if (column === 'done') return;
      const marks = cardMarks(task, NOW);
      expect(marks.chips.some(({ text }) => text === 'yours')).toBe(yours && column !== 'yours');
      expect(marks.chips.some(({ text }) => text === 'queued')).toBe(
        owner === 'agent' && column === 'agent-review' && !draft,
      );
      expect(marks.cancelling).toBe(cancelling);
      expect(marks.paused).toBe(draft && !cancelling && ['agent-review', 'yours'].includes(column));
    },
  );
});
