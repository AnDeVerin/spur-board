// What an integration token reads: the operations its listener serves, with their own inputs and
// allowlisted outputs. Every object is strict, so an answer with any other field fails to parse.
// The pull request facts, summaries, reviews, rounds, gates and waits reuse the catalog shapes, so a
// field added to one of those reaches integrations too. `test/integration-fields.ts` pins every
// path: a new one fails the contracts tests until it is allowed there or omitted here.
import { z } from 'zod';
import { taskGetInputSchema, taskHistoryInputSchema, statusInputSchema } from '../browser.ts';
import { TURN_OUTCOMES } from '../enums.ts';
import type { EventKind } from '../events.ts';
import { prFactsSchema } from '../facts.ts';
import type { OperationId } from './catalog.ts';
import { moveViewSchema } from './move-view-schema.ts';
import { taskTurnsShape } from './review-schemas.ts';
import {
  linkViewSchema,
  statusTaskSchema,
  taskPrFactsSchema,
  taskViewSchema,
  taskWhySchema,
} from './schemas.ts';
import { sourceViewSchema } from './source-view-schema.ts';
import {
  latestSubmissionSchema,
  prSummarySchema,
  statusReviewSchema,
  turnViewSchema,
} from './turn-schemas.ts';

/** The journal event kinds `task.history` shows an integration. */
export const INTEGRATION_HISTORY_KINDS = [
  'checks_changed',
  'head_moved',
  'mergeable_changed',
  'pr_state_changed',
  'review_submitted',
  'review_requested',
  'review_reported',
  'review_round_requested',
  'external_round',
  'task_moved',
  'turn_opened',
  'turn_taken',
  'turn_closed',
] as const satisfies readonly EventKind[];
export type IntegrationHistoryKind = (typeof INTEGRATION_HISTORY_KINDS)[number];

/**
 * Pull request facts without the fields that follow whichever project polled the pull request
 * last: in a repository two projects share, they can name the other project's tasks.
 */
export const integrationPrFactsSchema = prFactsSchema
  .omit({ ticketKeys: true, foundBy: true, requestEvents: true, ownReviews: true })
  .describe('Facts about one pull request.');
export type IntegrationPrFacts = z.output<typeof integrationPrFactsSchema>;

/** A pull request summary without its state, which integrations do not read. */
const integrationPrSummarySchema = prSummarySchema.omit({ state: true });

const taskIdentitySchema = taskViewSchema
  .pick({ key: true, project: true, column: true })
  .describe('The task: its key, project and column.');

const statusRowSchema = taskIdentitySchema
  .extend({
    turn: turnViewSchema
      .pick({ id: true, column: true, head: true })
      .nullable()
      .describe('The open turn of the task; null when none is open.'),
    prSummary: z
      .array(integrationPrSummarySchema)
      .nullable()
      .describe('One summary per observed linked pull request; null when none are observed.'),
    links: statusTaskSchema.shape.links.pick({ prs: true }).describe('Links of the task.'),
    prs: z
      .array(integrationPrFactsSchema)
      .optional()
      .describe('Latest facts for linked pull requests. Present only with detail.'),
    review: statusReviewSchema
      .optional()
      .describe('Where the review stands. Present only with detail, on a reviews task.'),
  })
  .describe('A task of the token projects.');

const sourceSchema = sourceViewSchema
  .pick({
    source: true,
    observedAt: true,
    lastCompleteAt: true,
    stale: true,
    warmingUp: true,
  })
  .extend({
    project: z.string().min(1).describe('Project whose tracker or repository this source polls.'),
  })
  .describe('Freshness of one source.');

const turnSchema = turnViewSchema
  .pick({ id: true, column: true, addressee: true, at: true, head: true })
  .extend({
    takenAt: z.iso
      .datetime()
      .nullable()
      .describe('When the turn was taken, ISO 8601 UTC; null until it is taken.'),
    closedAt: z.iso
      .datetime()
      .nullable()
      .describe('When the turn closed, ISO 8601 UTC; null while it is open.'),
    outcome: z
      .enum(TURN_OUTCOMES)
      .nullable()
      .describe('How the turn closed; null while it is open.'),
  })
  .describe('A turn: the executor of a column is asked to act on the task.');

const linkedPrFactsSchema = taskPrFactsSchema
  .extend({
    facts: integrationPrFactsSchema
      .nullable()
      .describe('Stored facts, as status.get lists them in prs; null before the PR is observed.'),
    summary: integrationPrSummarySchema
      .nullable()
      .describe(
        'Compact facts, as status.get prSummary lists them; null before the PR is observed.',
      ),
  })
  .describe('Stored facts of one linked pull request.');

const submissionSchema = latestSubmissionSchema
  .unwrap()
  .unwrap()
  .omit({ reason: true, pendingUntil: true })
  .nullable()
  .describe('Latest accepted submission, pending and voided included; null when none.');

const whySchema = taskWhySchema
  .pick({
    column: true,
    dispatcher: true,
    holds: true,
    pendingSubmit: true,
    gates: true,
    checksWaivedBy: true,
    alsoOn: true,
    waiting: true,
  })
  .extend({
    waitsFor: taskWhySchema.shape.waitsFor
      .unwrap()
      .describe('What the task waits for and who acts next, without block IDs or given reasons.'),
    submittedWithoutCommit: taskWhySchema.shape.submittedWithoutCommit
      .unwrap()
      .pick({ turn: true, at: true })
      .optional()
      .describe("The current visit's turn closed by a submit without a commit; absent otherwise."),
    moves: z
      .array(moveViewSchema.omit({ actor: true, text: true }))
      .describe('The last 5 column moves, oldest first.'),
  })
  .describe('Why the task is in its column and what the dispatcher waits for.');

/**
 * The operations the integration listener serves. The listener answers only these ids, and each
 * also needs the `integration` grant in the catalog.
 */
export const INTEGRATION_OPERATIONS = {
  'status.get': {
    input: z.strictObject({
      project: statusInputSchema.shape.project.describe(
        'Project to limit the tasks to; absent means every project of the token. Sources always cover every project of the token.',
      ),
      detail: statusInputSchema.shape.detail.describe(
        'Add pull request facts and the review of a reviews task; absent means compact rows.',
      ),
    }),
    output: z.strictObject({
      tasks: z.array(statusRowSchema).describe('Tasks of the requested projects.'),
      sources: z
        .array(sourceSchema)
        .describe('Tracker and GitHub pull request sources of the token projects.'),
      daemon: z
        .strictObject({
          version: z.string().min(1).describe('Product version of the running daemon.'),
        })
        .describe('The running daemon.'),
    }),
  },
  'task.get': {
    input: taskGetInputSchema.pick({ task: true, detail: true }).extend({
      why: taskGetInputSchema.shape.why.describe(
        'Explain why the task is in its column: what it waits for, gates, holds and the last moves; absent means no explanation.',
      ),
      includePrFacts: taskGetInputSchema.shape.includePrFacts.describe(
        'Add the stored facts and summary of each linked pull request, as status.get shows them with detail; absent means none.',
      ),
    }),
    output: z.strictObject({
      task: taskIdentitySchema,
      submission: submissionSchema,
      links: z
        .array(linkViewSchema.pick({ ref: true, state: true, approvals: true }))
        .describe('Linked pull requests.'),
      prFacts: z
        .array(linkedPrFactsSchema)
        .optional()
        .describe('Present only with includePrFacts: one entry per linked pull request.'),
      turn: turnSchema.nullable().describe('The open turn of the task; null when none is open.'),
      turns: z
        .array(turnSchema)
        .optional()
        .describe('Present only with detail: the last 5 closed turns, newest first.'),
      rounds: taskTurnsShape.rounds,
      ownReviews: taskTurnsShape.ownReviews,
      missingRounds: taskTurnsShape.missingRounds,
      why: whySchema.optional().describe('Present only with why.'),
    }),
  },
  'task.history': {
    input: taskHistoryInputSchema,
    output: z.strictObject({
      task: taskIdentitySchema,
      events: z
        .array(
          z
            .strictObject({
              at: z.iso.datetime().describe('When it happened, ISO 8601 UTC.'),
              kind: z.enum(INTEGRATION_HISTORY_KINDS).describe('Journal event kind.'),
              summary: z.string().describe('What happened, in one line.'),
            })
            .describe('One journal event.'),
        )
        .describe('Journal events of the listed kinds, oldest first by time.'),
    }),
  },
} as const satisfies Partial<Record<OperationId, { input: z.ZodObject; output: z.ZodObject }>>;
export type IntegrationOperationId = keyof typeof INTEGRATION_OPERATIONS;
