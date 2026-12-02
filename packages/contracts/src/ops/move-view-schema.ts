import { z } from 'zod';
import { ANY_COLUMN_IDS } from '../enums.ts';
import { GATE_REASONS, MOVE_REASONS, REVIEWS_MOVE_REASONS } from '../events.ts';
import { actorIdSchema } from '../ids.ts';

/** One column move from the journal: a dispatcher move, a return to Dev or a correction. */
export const moveViewSchema = z
  .strictObject({
    at: z.iso.datetime().describe('When the task moved, ISO 8601 UTC.'),
    kind: z
      .enum([
        'task_moved',
        'task_shadow_moved',
        'task_corrected',
        'task_manually_moved',
        'task_mirror_moved',
      ])
      .describe(
        'task_moved moves the column, task_shadow_moved only the shadow column, task_corrected is an operator correction, task_manually_moved is an operator Todo-group placement, task_mirror_moved is a placement between todo and ready-for-dev by the GitHub Project mirror.',
      ),
    actor: actorIdSchema,
    from: z.enum(ANY_COLUMN_IDS).describe('Column the task left.'),
    to: z.enum(ANY_COLUMN_IDS).describe('Column the task entered.'),
    reason: z
      .enum([
        ...MOVE_REASONS,
        ...REVIEWS_MOVE_REASONS,
        'returned',
        'corrected',
        'manual',
        'mirrored',
      ])
      .describe(
        'Why it moved: a dispatcher reason, review_due, verdict, approval_dismissed, no_verdict, skipped, merged_before_review, request_withdrawn or closed (a reviews task: a review round is due or the operator asked for one, our latest verdict, our approval dismissed on the head, no verdict of ours to place a reopened PR or a task the operator reviews that leaves Review, Author or Approved, a trivial change reported skipped, the PR merged before any review of ours, the request withdrawn, the PR closed unmerged), returned (executor return), corrected (operator correction), manual (operator Todo-group placement), or mirrored (GitHub Project mirror).',
      ),
    gate: z
      .array(z.enum(GATE_REASONS))
      .describe('The failing gate reasons of a gate_broken move; empty otherwise.'),
    text: z
      .string()
      .nullable()
      .describe(
        'The block a return opened, the literal reason for an operator correction or manual move, or the source id of a mirror move; null otherwise.',
      ),
    pr: z
      .string()
      .optional()
      .describe(
        'The merged PR a merged move was decided by, as <owner>/<repo>#<number>; absent on other moves and on merged moves journaled before the board recorded it.',
      ),
  })
  .describe('A column move of a task.');
