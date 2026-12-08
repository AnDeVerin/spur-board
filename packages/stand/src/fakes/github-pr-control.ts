// The state of a fake GitHub pull request and the `stand fake github pr` verbs that change it.
import { z } from 'zod';

const SHA = /^[0-9a-f]{40,64}$/;

const actorSchema = z.strictObject({ login: z.string().min(1) }).nullable();
// Comment and review authors also name their type, as GitHub's Actor union does.
const typedActorSchema = z
  .strictObject({ __typename: z.string().min(1), login: z.string().min(1) })
  .nullable();
// A comment's text; only the reviewer status marker on its last line matters to the board.
const commentBody = { body: z.string().default('Stand comment.') };
// When a comment, review or inline comment was last edited; null when never.
const lastEditedAt = { lastEditedAt: z.iso.datetime().nullable().default(null) };
// A check suite's node id, which joins its check runs to the suite list; null unless seeded.
const suiteId = z.string().min(1).nullable().default(null);
// The Actions workflow run of a suite; its number and attempt order suites created in one second.
const workflowRunSchema = z
  .strictObject({
    event: z.string().min(1),
    runNumber: z.number().int().positive().default(1),
    runAttempt: z.number().int().positive().default(1),
    workflow: z.strictObject({ id: z.string().min(1) }),
  })
  .nullable()
  .default(null);
const contextSchema = z.discriminatedUnion('__typename', [
  z.strictObject({
    __typename: z.literal('CheckRun'),
    name: z.string().min(1),
    status: z.string(),
    conclusion: z.string().nullable(),
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    checkSuite: z
      .strictObject({
        createdAt: z.string(),
        id: suiteId,
        // The Actions workflow or the app that ran the check; GitHub sends null when absent.
        workflowRun: workflowRunSchema,
        app: z
          .strictObject({ id: z.string().min(1) })
          .nullable()
          .default(null),
      })
      .nullable(),
    isRequired: z.boolean(),
  }),
  z.strictObject({
    __typename: z.literal('StatusContext'),
    context: z.string().min(1),
    state: z.string(),
    createdAt: z.string(),
    isRequired: z.boolean(),
  }),
]);
const reviewerSchema = z.discriminatedUnion('__typename', [
  z.strictObject({ __typename: z.literal('User'), login: z.string().min(1) }),
  z.strictObject({ __typename: z.literal('Mannequin'), login: z.string().min(1) }),
  z.strictObject({ __typename: z.literal('Bot'), login: z.string().min(1) }),
  z.strictObject({ __typename: z.literal('Team'), slug: z.string().min(1) }),
  z.strictObject({ __typename: z.literal('EnterpriseTeam'), slug: z.string().min(1) }),
]);
const fieldsSchema = z.strictObject({
  title: z.string(),
  updatedAt: z.iso.datetime(),
  mergedAt: z.iso.datetime().nullable(),
  closedAt: z.iso.datetime().nullable(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  author: actorSchema,
  headRefName: z.string().min(1),
  // The base branch; `main` unless seeded.
  baseRefName: z.string().min(1).optional(),
  headRefOid: z.string().regex(SHA),
  contexts: z.array(contextSchema),
  // The head commit's check suites, answered under `statusCheckRollup.commit`; none unless
  // seeded, and no verb changes them.
  checkSuites: z.array(
    z.strictObject({
      id: suiteId,
      status: z.string(),
      createdAt: z.iso.datetime(),
      workflowRun: workflowRunSchema,
    }),
  ),
  reviews: z.array(
    z.strictObject({
      author: typedActorSchema,
      state: z.string(),
      commit: z.strictObject({ oid: z.string() }).nullable(),
      submittedAt: z.string().nullable(),
      ...lastEditedAt,
    }),
  ),
  comments: z.array(
    z.strictObject({
      author: typedActorSchema,
      createdAt: z.iso.datetime(),
      ...commentBody,
      ...lastEditedAt,
    }),
  ),
  // Each inline comment names its review by index in `reviews`; null for a pending review.
  reviewThreads: z.array(
    z.strictObject({
      isResolved: z.boolean(),
      isOutdated: z.boolean().default(false),
      comments: z
        .array(z.strictObject({ review: z.int().nonnegative().nullable(), ...lastEditedAt }))
        .default([]),
    }),
  ),
  reviewRequests: z.array(
    z.strictObject({ requestedReviewer: reviewerSchema.nullable(), asCodeOwner: z.boolean() }),
  ),
  // The PR's review request events, oldest first, answered by `timelineItems`; `create` writes
  // one `ReviewRequestedEvent` per pending request at the PR's updatedAt unless seeded.
  requestEvents: z.array(
    z.strictObject({
      __typename: z.enum(['ReviewRequestedEvent', 'ReviewRequestRemovedEvent']),
      requestedReviewer: reviewerSchema.nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
  closingIssuesReferences: z
    .array(
      z
        .strictObject({
          number: z.int().positive(),
          repository: z.strictObject({ nameWithOwner: z.string() }).nullable(),
        })
        .nullable(),
    )
    .nullable(),
  // The PR's commits, oldest first, the last one at `headRefOid`. Each names the top-level
  // entries it changes against its first parent, `name/` for a directory; a parent not listed
  // is base history. `create` defaults to one commit at the head.
  commits: z.array(
    z.strictObject({
      oid: z.string().regex(SHA),
      parents: z.array(z.string().regex(SHA)),
      changed: z.array(z.string().regex(/^[^/\s]+\/?$/)).default([]),
    }),
  ),
});
/** What `create` accepts; each field replaces its default. An empty `contexts` means no rollup. */
const seedSchema = fieldsSchema.partial();
export type Seed = z.output<typeof seedSchema>;
export type Pr = z.output<typeof fieldsSchema> & { repo: string; number: number };

const target = {
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  number: z.int().positive(),
};
// An omitted author is `stand-bot` for a bot and `stand-reviewer` otherwise, so a bot entry never
// shares the reviewer's login: the dispatcher drops every approval of a login with bot feedback.
const feedbackAuthor = { author: z.string().min(1).optional(), bot: z.boolean().default(false) };
// A user's login, or `org/slug` for a team.
const reviewer = { reviewer: z.string().regex(/^[^/\s]+(\/[^/\s]+)?$/) };
export const prControlSchema = z.discriminatedUnion('verb', [
  z.strictObject({ ...target, verb: z.literal('create'), seed: seedSchema.default({}) }),
  z.strictObject({ ...target, verb: z.literal('approve') }),
  z.strictObject({ ...target, verb: z.literal('ci-red') }),
  z.strictObject({ ...target, verb: z.literal('ci-green') }),
  z.strictObject({ ...target, verb: z.literal('merge') }),
  z.strictObject({ ...target, verb: z.literal('close') }),
  z.strictObject({ ...target, verb: z.literal('reopen') }),
  // Turns the PR into a draft, or marks it ready for review; its pending requests stay.
  z.strictObject({ ...target, verb: z.literal('draft') }),
  z.strictObject({ ...target, verb: z.literal('ready') }),
  z.strictObject({ ...target, verb: z.literal('conflict') }),
  z.strictObject({ ...target, verb: z.literal('push'), sha: z.string().regex(SHA) }),
  // Merges the base branch into the PR: a new head `sha` with the old head and a base commit as
  // parents and the old head's tree; `carryReviews` moves the reviews on the old head to `sha`.
  z.strictObject({
    ...target,
    verb: z.literal('base-merge'),
    sha: z.string().regex(SHA),
    carryReviews: z.boolean().default(false),
  }),
  z.strictObject({ ...target, verb: z.literal('comment'), ...feedbackAuthor, ...commentBody }),
  // Edits the comment at `index` (0 is the oldest) at the stand clock; the PR's updatedAt stays.
  z.strictObject({
    ...target,
    verb: z.literal('edit'),
    index: z.int().nonnegative(),
    body: z.string().optional(),
  }),
  z.strictObject({
    ...target,
    verb: z.literal('review'),
    ...feedbackAuthor,
    state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']),
    // Unresolved review threads the review opens on the head, as inline notes do.
    threads: z.int().min(0).default(0),
    // The threads' first comments belong to this review, as on GitHub; else to no review.
    inline: z.boolean().default(false),
  }),
  // Resolves the thread with this id, or every thread when omitted.
  z.strictObject({ ...target, verb: z.literal('resolve'), thread: z.string().min(1).optional() }),
  // Replies in the thread with this id: a commented review by the author holding the reply.
  z.strictObject({
    ...target,
    verb: z.literal('reply'),
    thread: z.string().min(1),
    ...feedbackAuthor,
  }),
  // Adds a pending review request, or removes one, each with its timeline event.
  z.strictObject({ ...target, verb: z.literal('request-review'), ...reviewer }),
  z.strictObject({ ...target, verb: z.literal('remove-review-request'), ...reviewer }),
]);
// Sets a new head: one failed or passed push check (red or green), or none (unchecked).
// A failed scheduled run is added when `scheduledFailure` is given.
export const branchControlSchema = z.strictObject({
  repo: target.repo,
  state: z.enum(['red', 'green', 'unchecked']),
  check: z.string().min(1).default('build'),
  scheduledFailure: z.string().min(1).optional(),
});
export const PR_VERBS = new Set<string>(
  prControlSchema.options.map((option) => option.shape.verb.value),
);
export type Verb = Exclude<z.output<typeof prControlSchema>, { verb: 'create' }>;
