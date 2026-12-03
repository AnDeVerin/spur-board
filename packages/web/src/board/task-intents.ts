// The writes of the open task view that a turn, a block or a comment does not own.
import type { Output } from '../lib/api.ts';
import type { createBoardIntent } from './intents.ts';

/**
 * One idempotent intent per call on `boardIntent`. A confirmed one re-reads the board; a review
 * write re-reads the open task too, whose facts and rounds it changes.
 */
export function createTaskIntents(
  boardIntent: ReturnType<typeof createBoardIntent>,
  refreshStatus: () => void,
  refreshTask: () => void,
) {
  const reread = () => {
    refreshStatus();
    refreshTask();
  };
  return {
    /** End an agent's wait on turn `turn` as the operator. */
    endWaitIntent: (turn: string) => boardIntent('task.wait', { turn, end: true }, refreshStatus),
    /** Take the review of `task` over from the agent. */
    takeOverIntent: (task: string, reason: string) =>
      boardIntent('review.take', { task, reason }, reread),
    /** Ask for a round on `task`; `onAnswer` gets the answer before the run resolves. */
    newRoundIntent: (task: string, onAnswer: (answer: Output<'review.round'>) => void) =>
      boardIntent('review.round', { task }, (answer) => {
        onAnswer(answer);
        reread();
      }),
  };
}
