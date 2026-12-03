// The reviews flow operations: the inputs and outputs of `review.report`, `review.take`,
// `review.round` and `review.cancelled`, the cancelled turns of `inbox.get`, and the turns, rounds
// and own reviews of `task.get`.
import { z } from 'zod';
import { REVIEW_VERDICTS, ROUND_STARTERS, TURN_OUTCOMES } from '../enums.ts';
import { commitShaSchema, REVIEW_STATES, webUrl } from '../facts.ts';
import { taskKeyInputSchema, taskKeySchema, turnIdSchema } from '../ids.ts';
import { taskViewSchema } from './schemas.ts';
import { taskTurnSchema } from './turn-schemas.ts';

const count = (priority: string) => z.int().min(0).describe(`Number of ${priority} findings.`);
const verdict = z
  .enum(REVIEW_VERDICTS)
  .describe(
    'approve: p1 and p2 are 0. request_changes: p1 or p2 is above 0. skipped: a trivial change was not reviewed, every count is 0.',
  );

// Contradictions between fields are refused in the handler (`report_invalid`): a refinement
// message reaches neither MCP nor HTTP.
export const reviewReportInputSchema = z.strictObject({
  turn: turnIdSchema.describe('The agent-review turn you took (T9), open or closed since.'),
  sha: commitShaSchema.max(64).describe('Full commit SHA you reviewed, lowercase.'),
  verdict,
  reviewId: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9_=-]+$/)
    .optional()
    .describe(
      'Id of the review on GitHub: its node id or its number. Required for approve and request_changes.',
    ),
  p1: count('P1'),
  p2: count('P2'),
  p3: count('P3'),
  note: z
    .string()
    .max(200)
    .regex(/^[^\r\n]*\S[^\r\n]*$/)
    .optional()
    .describe('One nonblank line for the operator, up to 200 characters.'),
});

export const reviewReportOutputSchema = z.strictObject({
  task: taskViewSchema,
  turn: turnIdSchema.describe('The reported turn.'),
  sha: commitShaSchema.describe('The reported commit SHA.'),
  verdict,
  late: z
    .boolean()
    .describe(
      "Whether the report was only stored: the turn was closed, the flow does not run, or sha was not the Board's head.",
    ),
  closed: z.boolean().describe('Whether the turn is closed now.'),
  head: commitShaSchema
    .nullable()
    .describe("The Board's current head of the pull request; null when it knows none."),
});

export const reviewTakeInputSchema = z.strictObject({
  task: taskKeyInputSchema,
  reason: z
    .string()
    .min(1)
    .max(20_000)
    .regex(/\S/)
    .describe(
      'Why the operator takes the review over, kept exactly in the journal; must contain non-whitespace text.',
    ),
});

export const reviewTakeOutputSchema = z.strictObject({
  task: taskViewSchema,
  cancelled: turnIdSchema
    .nullable()
    .describe(
      'The taken turn this call cancelled, whose reviewer the orchestrator must stop and confirm; null when no round ran.',
    ),
});

export const reviewRoundInputSchema = z.strictObject({ task: taskKeyInputSchema });

export const reviewRoundOutputSchema = z.strictObject({
  task: taskViewSchema,
  turn: turnIdSchema.describe('The open turn: the new one, the untaken one, or the running one.'),
  queued: z
    .boolean()
    .describe('Whether one more round waits for the running turn to end; at most one is queued.'),
});

export const reviewCancelledInputSchema = z.strictObject({
  turn: turnIdSchema.describe('The cancelled agent-review turn (T9) whose reviewer stopped.'),
});

export const reviewCancelledOutputSchema = z.strictObject({
  task: taskViewSchema,
  turn: turnIdSchema.describe('The turn whose cancellation is confirmed.'),
});

/** A cancelled turn in `inbox.get` that waits for `review.cancelled`. */
export const inboxCancellationSchema = z
  .strictObject({
    turn: turnIdSchema.describe('The cancelled turn.'),
    task: taskKeySchema.describe('Reviews task of the turn.'),
    pr: z.string().describe('The pull request, as <owner>/<repo>#<number>.'),
    head: commitShaSchema
      .nullable()
      .describe('Head commit when the turn opened; null when the Board knew none.'),
  })
  .describe('A cancelled turn whose reviewer must be stopped and confirmed.');

/**
 * An own review of the operator in `task.get`. Not the `ownReviews` of the pull request facts, which
 * hold every review by the flow's reviewer, the agent's and comments included.
 */
const taskOwnReviewSchema = z
  .strictObject({
    state: z
      .enum(REVIEW_STATES)
      .exclude(['commented'])
      .describe('State of the review; a comment is never listed.'),
    head: commitShaSchema.describe('Commit the review was given on.'),
    at: z.iso.datetime().describe('When the review was submitted, ISO 8601 UTC.'),
    url: webUrl.nullable().describe('Web URL of the review; null when not read.'),
  })
  .describe("The operator's own review of a reviews task, with no counts.");

/** One review round of a reviews task: an `agent-review` turn with its report. */
const reviewRoundSchema = z
  .strictObject({
    number: z.int().min(1).describe('Place of the round among the rounds of the task, from 1.'),
    turn: turnIdSchema.describe('The turn of the round.'),
    head: commitShaSchema
      .nullable()
      .describe('Head commit when the round started; null when the Board knew none.'),
    startedBy: z
      .enum(ROUND_STARTERS)
      .nullable()
      .describe(
        'What started the round: request, re_request (a repeated request), new_commit (a new head) or operator. Null for a round older than this field.',
      ),
    startedAt: z.iso.datetime().describe('When the round started, ISO 8601 UTC.'),
    endedAt: z.iso
      .datetime()
      .nullable()
      .describe('When the round ended, ISO 8601 UTC; null while its turn is open.'),
    outcome: z
      .enum(TURN_OUTCOMES)
      .nullable()
      .describe('How the turn closed; null while it is open.'),
    report: z
      .strictObject({
        verdict: verdict.describe('The reported verdict.'),
        sha: commitShaSchema.describe('The reported commit SHA.'),
        p1: count('P1'),
        p2: count('P2'),
        p3: count('P3'),
        note: z.string().nullable().describe('The note of the report; null when not given.'),
        reviewId: z
          .string()
          .nullable()
          .describe('Id of the review on GitHub as reported; null when not given.'),
        url: z
          .url({ protocol: /^https?$/ })
          .nullable()
          .describe('Web URL of the review; null when the Board cannot tell it.'),
        late: z.boolean().describe('Whether the report was only stored and moved nothing.'),
        text: z
          .string()
          .optional()
          .describe(
            'Why the report is late: present only for a late report of a turn the operator cancelled.',
          ),
        at: z.iso.datetime().describe('When the report was stored, ISO 8601 UTC.'),
        boardOnly: z
          .boolean()
          .optional()
          .describe(
            'Whether GitHub shows no such review: a complete poll since the report did not find it; false also while no such poll ran. Absent from an older daemon and when the project left the config.',
          ),
        postedAt: z.iso
          .datetime()
          .optional()
          .describe(
            'When the reported review was submitted, ISO 8601 UTC, as GitHub shows it on the reported commit; present only once it does.',
          ),
      })
      .nullable()
      .describe('The accepted report, else the newest late one; null when none was sent.'),
    unreported: taskOwnReviewSchema
      .optional()
      .describe(
        'The earliest review of ours on GitHub the running round has not reported; present only while there is one.',
      ),
  })
  .describe('A review round of a reviews task.');

/** The turns, rounds and own reviews of `task.get`. */
export const taskTurnsShape = {
  turn: taskTurnSchema.nullable().describe("The task's unclosed turn; null when none is open."),
  turns: z
    .array(taskTurnSchema)
    .optional()
    .describe('Present only with detail: the last 5 closed turns, newest first.'),
  rounds: z
    .array(reviewRoundSchema)
    .optional()
    .describe('Review rounds of a reviews task, oldest first; absent on a dev task.'),
  ownReviews: z
    .array(taskOwnReviewSchema)
    .optional()
    .describe(
      "The operator's own reviews on GitHub of a reviews task, which no round report names, oldest first; absent on a dev task.",
    ),
  missingRounds: z
    .array(z.int().min(1))
    .optional()
    .describe(
      'Numbers of the rounds of a reviews task whose reports name a review GitHub does not show, as the review-missing: items name them, each once, oldest first; absent on a dev task and when the project left the config.',
    ),
};

/**
 * The operator's two writes as `browserOperations` entries (`../browser.ts`), kept beside their
 * schemas: the web review-request view calls them, and the catalog shares the same schema objects.
 */
export const reviewWriteOperations = {
  'review.take': {
    id: 'review.take',
    kind: 'mutation',
    input: reviewTakeInputSchema,
    output: reviewTakeOutputSchema,
  },
  'review.round': {
    id: 'review.round',
    kind: 'mutation',
    input: reviewRoundInputSchema,
    output: reviewRoundOutputSchema,
  },
} as const;
