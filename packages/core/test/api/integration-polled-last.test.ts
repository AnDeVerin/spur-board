import { configSchema, prSourceId, type PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createObservationCore } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  DEV_KEY,
  FOREIGN,
  integrationApp,
  integrationConfig,
  OWN_HEAD,
  OWN_PR,
  PRIVATE,
  REVIEWS_KEY,
  seededStore,
  SHARED_PR,
  valueOf,
} from '../support/integration.ts';

// Projects `a` and `b` share two pull requests: one on the dev task of `a`, one on its reviews
// task. The same facts reach two boards. On one, `a` polled them last; on the other, `b` did, which
// differs in its reviewer, checks gate, source health, ticket keys and how it finds pull requests.
// The token reads `a`: whatever differs between its answers shows something of `b`.

const [a, b] = integrationConfig.projects;
const boardConfig = (own: Gate, other: Gate) =>
  configSchema.parse({
    ...integrationConfig,
    projects: [
      { ...a, checksGate: own },
      {
        ...b,
        checksGate: other,
        repos: ['o/shared', 'o/own'],
        spurProjects: [
          { name: 'pool', role: 'worker' },
          { name: 'qa-b', role: 'orchestrator' },
        ],
        flows: { reviews: { mode: 'on', orchestrator: 'qa-b', reviewerLogin: 'their-reviewer' } },
      },
    ],
  });
type Gate = 'dev' | 'external-review';

/** The differences `docs/integrations.md` names, on the reviews task only, each with its reason. */
const NAMED: Record<string, string> = {
  'task.ownReviews': 'the list is of the reviewer of the project that polled last',
  'task.missingRounds': 'judged against that list',
  'task.rounds[].report.boardOnly': 'judged against that list',
  'task.rounds[].report.postedAt': 'read from that list',
  'task.rounds[].report.url': 'read from that list; null when the review ID is no number',
  'status.review.verdict': 'from the round reports alone',
};

/**
 * Whose the approval of `our-reviewer` at 06:30 is, by when the running round began, with what the
 * guide names only for it and whether a poll of `a` journals it as the operator's.
 */
const ROUNDS = {
  'the running round': {
    since: '2026-11-04T06:25:00.000Z',
    named: { 'task.rounds[].unreported': 'read from that list' },
    labelled: false,
  },
  'the operator': { since: '2026-11-04T06:35:00.000Z', named: {}, labelled: true },
};

/** What `b` reads of a pull request in place of what `a` reads. */
const THEIRS: Partial<PrFacts> = {
  ticketKeys: [FOREIGN.key],
  ownReviews: [
    {
      id: 'PRR_theirs',
      state: 'dismissed',
      commitSha: 'd'.repeat(40),
      submittedAt: '2026-11-04T07:05:00.000Z',
      url: 'https://github.com/o/own/pull/5#pullrequestreview-77',
    },
  ],
};
const PRS = [
  {
    own: { ...SHARED_PR, ticketKeys: [DEV_KEY] },
    other: { ...SHARED_PR, ...THEIRS, foundBy: 'review' as const },
  },
  { own: OWN_PR, other: { ...OWN_PR, ...THEIRS, foundBy: 'author' as const } },
];
/** The change under test: a cancelled check and a new review, the same for both projects. */
const CHANGED: Partial<PrFacts> = {
  checks: [
    { name: 'unit', state: 'success', completedAt: '2026-11-04T07:10:00.000Z' },
    { name: 'lint', state: 'cancelled', completedAt: '2026-11-04T07:50:00.000Z' },
  ],
  reviews: [
    {
      reviewer: 'approver-login',
      state: 'approved',
      commitSha: OWN_HEAD,
      submittedAt: '2026-11-04T07:51:00.000Z',
    },
    // `ownReviews` of `a` lists it too.
    {
      reviewer: 'our-reviewer',
      state: 'approved',
      commitSha: OWN_HEAD,
      submittedAt: '2026-11-04T06:30:00.000Z',
    },
  ],
};

/**
 * The polls after the first one: `last` is the project that polls last, `own` is `a`. It sees the
 * change first and last; the polls of `a` between bring its own count of the cancelled check to
 * the same state on both boards.
 */
const POLLS = {
  'in its grace window': ['last', 'own', 'last'],
  confirmed: ['last', 'own', 'own', 'own', 'last', 'last'],
} as const;

async function answers(
  last: 'a' | 'b',
  polls: readonly ('last' | 'own')[],
  roundSince: string,
  config: ReturnType<typeof boardConfig>,
) {
  const store = await seededStore();
  await approvedToken(store, {}, config);
  await scanTransaction(store, config, async (trx) => {
    // A poll of `b` links its own task by the ticket key, so the task has the link on both boards.
    await trx
      .insertInto('link')
      .values({
        ...sampleRows.link,
        id: 11,
        task_id: 3,
        repo: 'o/own',
        number: 5,
        pr_state: 'conflict',
      })
      .execute();
    // A running round keeps the reviews task where it is and awaits its report.
    await trx
      .insertInto('turn')
      .values({
        ...sampleRows.turn,
        id: 5,
        task_id: 2,
        column: 'agent-review' as 'review',
        epoch: 1,
        seq: 3,
        role: 'orchestrator:agent-review',
        reason: PRIVATE.opened,
        acked_by: `agent:qa/${PRIVATE.reviewer}`,
        acked_at: roundSince,
        closed_at: null,
        closed_reason: null,
        cancel_confirmed_at: null,
        created_at: roundSince,
        head_sha: OWN_HEAD,
        started_by: 'operator',
      })
      .execute();
  });
  let now = Date.parse('2026-11-04T07:58:00.000Z');
  const core = createObservationCore({ store, config, clock: { now: () => now } });
  const poll = async (project: 'a' | 'b', complete: boolean, facts: readonly PrFacts[]) => {
    const observedAt = new Date(now).toISOString();
    for (const repo of ['o/shared', 'o/own']) {
      const source = prSourceId(project, repo);
      await core.observe(source, {
        batch: {
          source,
          observedAt,
          complete,
          items: facts
            .filter((fact) => fact.repo === repo)
            .map((fact) => ({ kind: 'pr' as const, facts: fact })),
          entities: [],
        },
        effectiveComplete: complete,
        state: { gone: [], ...(complete ? { lastCompleteAt: observedAt } : {}) },
        outcomes: [],
      });
    }
  };
  await poll(
    'a',
    true,
    PRS.map(({ own }) => own),
  );
  for (const who of polls) {
    now += 15_000;
    const own = PRS.map((pr) => ({ ...pr.own, ...CHANGED }));
    if (who === 'own') await poll('a', true, own);
    // Only a complete poll counts a cancelled check, so `a` counts the same on both boards.
    else if (last === 'a') await poll('a', false, own);
    else {
      await poll('a', false, []);
      await poll(
        'b',
        true,
        PRS.map((pr) => ({ ...pr.other, ...CHANGED })),
      );
    }
  }
  for (const repo of ['o/shared', 'o/own'])
    await core.reportSourceState(prSourceId('b', repo), {
      blind: { reason: 'auth', message: 'blind' },
      gone: [],
    });

  const { call } = integrationApp(store, { config });
  const status = valueOf(await call('status.get', { detail: true })) as {
    tasks: { key: string }[];
    sources: unknown;
  };
  const read = async (task: string) => ({
    status: status.tasks.find(({ key }) => key === task),
    sources: status.sources,
    task: valueOf(await call('task.get', { task, why: true, detail: true, includePrFacts: true })),
    history: valueOf(await call('task.history', { task })),
  });
  const reviewEvents = await store.db
    .selectFrom('event')
    .select('payload')
    .where('kind', '=', 'review_submitted')
    .execute();
  return {
    dev: await read(DEV_KEY),
    reviews: await read(REVIEWS_KEY),
    labelled: reviewEvents.some(({ payload }) => payload.includes('"operatorReview":true')),
  };
}

/** The paths at which two answers differ, without array indexes; a named one is not entered. */
function differences(left: unknown, right: unknown, path = ''): string[] {
  if (Object.is(left, right)) return [];
  if (Object.hasOwn(NAMED, path))
    return JSON.stringify(left) === JSON.stringify(right) ? [] : [path];
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length)
    return left.flatMap((entry, index) => differences(entry, right[index], `${path}[]`));
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isObject(left) || !isObject(right)) return [path];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
    differences(left[key], right[key], path === '' ? key : `${path}.${key}`),
  );
}

const cases = (
  [
    ['external-review', 'dev'],
    ['dev', 'external-review'],
  ] as const
).flatMap(([own, other]) =>
  (['in its grace window', 'confirmed'] as const).flatMap((stage) =>
    (['the running round', 'the operator'] as const).map((by) => ({ own, other, stage, by })),
  ),
);

describe('an answer does not say which project polled the pull request last', () => {
  it.each(cases)(
    'checks gate $own against $other, a cancelled check $stage, a review by $by',
    async ({ own, other, stage, by }) => {
      const config = boardConfig(own, other);
      const { since, named, labelled } = ROUNDS[by];
      const ours = await answers('a', POLLS[stage], since, config);
      const theirs = await answers('b', POLLS[stage], since, config);
      expect(theirs.dev).toEqual(ours.dev);
      // The journals differ in the label, the histories do not.
      expect([ours.labelled, theirs.labelled]).toEqual([labelled, false]);
      expect(theirs.reviews.history).toEqual(ours.reviews.history);
      expect(JSON.stringify(ours.reviews.history)).toContain(
        '"Review by our-reviewer on o/own#5: approved"',
      );
      const found = new Set(differences(ours.reviews, theirs.reviews));
      expect([...found].sort()).toEqual(Object.keys({ ...NAMED, ...named }).sort());
      expect(JSON.stringify(theirs)).not.toContain('PRR_theirs');
    },
  );
});
