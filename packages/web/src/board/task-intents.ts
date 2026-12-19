// The writes of the open task view that a turn, a block or a comment does not own.
import type { createBoardIntent } from './intents.ts';
import { createRoundAsks } from './round-asks.ts';
import type { UpdateOptions } from './update.ts';

/**
 * One idempotent intent per call on `boardIntent`. A confirmed one re-reads the board; a review
 * write re-reads the open task too, whose facts and rounds it changes. `readCommentIntent` re-reads
 * nothing: the comment awaits its own read, to say when that one fails.
 */
export function createTaskIntents(
  boardIntent: ReturnType<typeof createBoardIntent>,
  refreshStatus: () => void,
  refreshTask: () => void,
  session: UpdateOptions['session'] | undefined,
) {
  const reread = () => {
    refreshStatus();
    refreshTask();
  };
  return {
    /** End an agent's wait on turn `turn` as the operator. */
    endWaitIntent: (turn: string) => boardIntent('task.wait', { turn, end: true }, refreshStatus),
    /** Mark `revision` of task comment `comment` as read by the operator. */
    readCommentIntent: (comment: string, revision: number) =>
      boardIntent('inbox.ack', { entries: [{ id: comment, revision }] }, () => undefined),
    /** Take the review of `task` over from the agent. */
    takeOverIntent: (task: string, reason: string) =>
      boardIntent('review.take', { task, reason }, reread),
    /** The New round requests, one per task while its outcome is open. */
    roundAsks: createRoundAsks(boardIntent, reread, session),
  };
}
