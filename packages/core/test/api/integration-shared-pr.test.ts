import { configSchema, prSourceId, type PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createQuery } from '../../src/index.ts';
import { emit } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  integrationApp,
  integrationConfig,
  OWN_HEAD,
  OWN_PR,
  OWN_SOURCE,
  PRIVATE,
  REVIEWS_KEY,
  seededStore,
  valueOf,
} from '../support/integration.ts';

// Projects `a` and `b` both review pull requests of `o/own`, each with its own reviewer. The Board
// keeps one row of the pull request, with the reviews by the reviewer of the project that polled
// it last. The token reads `a`; the reviews task is of `a`.

const [a, b] = integrationConfig.projects;
const config = configSchema.parse({
  ...integrationConfig,
  projects: [
    a,
    {
      ...b,
      repos: ['o/shared', 'o/own'],
      spurProjects: [
        { name: 'pool', role: 'worker' },
        { name: 'qa-b', role: 'orchestrator' },
      ],
      flows: { reviews: { mode: 'on', orchestrator: 'qa-b', reviewerLogin: 'their-reviewer' } },
    },
  ],
});
const OTHER_SOURCE = prSourceId('b', 'o/own');
const THEIRS = {
  id: 'PRR_theirs',
  state: 'dismissed',
  commitSha: 'd'.repeat(40),
  submittedAt: '2026-11-04T07:05:00.000Z',
  url: 'https://github.com/o/own/pull/5#pullrequestreview-77',
} as const;
/** What names the other reviewer's review in an answer. */
const THEIR_TEXT = [THEIRS.id, 'pullrequestreview-77', THEIRS.commitSha, THEIRS.submittedAt];

const REPORTED = [
  { verdict: 'request_changes', sha: OWN_HEAD, p1: 1, reviewId: 'PRR_round', url: null },
  { verdict: 'approve', sha: OWN_HEAD, p1: 0, reviewId: 'PRR_gone', url: null },
];

interface TaskAnswer {
  rounds: { report: Record<string, unknown> | null; unreported?: unknown }[];
  ownReviews?: unknown[];
  missingRounds?: number[];
  why: { waitsFor: { text: string } };
}
interface StatusAnswer {
  tasks: { key: string; review?: Record<string, unknown> }[];
}

async function board() {
  const store = await seededStore();
  await approvedToken(store, {}, config);
  const { call, clock, registry } = integrationApp(store, { config });
  const query = createQuery({ store, clock, config });
  /** Stores the pull request as a poll of `source` leaves it. */
  const poll = (source: string, patch: Partial<PrFacts> = {}) => {
    const facts = { ...OWN_PR, ...patch };
    return scanTransaction(store, config, (trx) =>
      trx
        .updateTable('pr_snapshot')
        .set({ source, state: facts.state, detail: JSON.stringify(facts) })
        .where('repo', '=', 'o/own')
        .where('number', '=', 5)
        .execute(),
    );
  };
  const input = { task: REVIEWS_KEY, why: true, detail: true, includePrFacts: true };
  const reviewOf = ({ tasks }: StatusAnswer) =>
    tasks.find(({ key }) => key === REVIEWS_KEY)?.review;
  const integration = async () => {
    const task = valueOf(await call('task.get', input)) as TaskAnswer;
    const status = valueOf(await call('status.get', { detail: true })) as StatusAnswer;
    const history = valueOf(await call('task.history', { task: REVIEWS_KEY }));
    return { task, status, history, review: reviewOf(status) };
  };
  const operator = async () => {
    const task = (await query(registry['task.get'], input, 'operator')) as TaskAnswer;
    const status = (await query(
      registry['status.get'],
      { detail: true },
      'operator',
    )) as StatusAnswer;
    return { task, review: reviewOf(status) };
  };
  return { store, poll, integration, operator };
}

describe('a pull request two projects review', () => {
  it('leaves the reviews out while the other project polled last, and gives them back after', async () => {
    const { poll, integration, operator } = await board();
    const own = await integration();
    expect(own.task).toMatchObject({
      rounds: [
        { report: { boardOnly: false, postedAt: '2026-11-04T05:20:00.000Z' } },
        { report: { boardOnly: true } },
      ],
      ownReviews: [{ state: 'approved' }],
      missingRounds: [2],
    });
    expect(own.review).toMatchObject({ verdict: { state: 'approved', by: 'operator' } });

    await poll(OTHER_SOURCE, { ownReviews: [THEIRS] });
    const shared = await integration();
    for (const text of THEIR_TEXT) expect(JSON.stringify(shared)).not.toContain(text);
    expect(shared.task).not.toHaveProperty('ownReviews');
    expect(shared.task).not.toHaveProperty('missingRounds');
    expect(shared.task.rounds.map(({ report }) => report)).toMatchObject(REPORTED);
    for (const { report } of shared.task.rounds) {
      expect(report).not.toHaveProperty('boardOnly');
      expect(report).not.toHaveProperty('postedAt');
    }
    // The newest round report alone, with its findings.
    expect(shared.review).toEqual({
      ...own.review,
      due: null,
      waitsSince: null,
      headMoved: false,
      verdict: {
        state: 'approved',
        by: 'agent',
        findings: { p1: 0, p2: 0, p3: 0 },
        boardOnly: false,
      },
    });
    expect(shared.history).toEqual(own.history);

    // The operator reads the row as it is.
    const all = await operator();
    expect(all.task).toMatchObject({
      rounds: [{ report: { boardOnly: true } }, { report: { boardOnly: true } }],
      ownReviews: [{ state: 'dismissed', head: THEIRS.commitSha, url: THEIRS.url }],
      missingRounds: [1, 2],
    });
    expect(all.review).toMatchObject({
      headMoved: true,
      verdict: { state: 'dismissed', by: 'operator' },
    });

    await poll(OWN_SOURCE);
    expect(await integration()).toEqual(own);
  });

  it('names no unreported review of the other reviewer in a running round', async () => {
    const { store, poll, integration, operator } = await board();
    await scanTransaction(store, config, (trx) =>
      trx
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
          acked_at: '2026-11-04T07:01:00.000Z',
          closed_at: null,
          closed_reason: null,
          cancel_confirmed_at: null,
          created_at: '2026-11-04T07:00:00.000Z',
          head_sha: OWN_HEAD,
          started_by: 'operator',
        })
        .execute(),
    );
    await poll(OTHER_SOURCE, { ownReviews: [THEIRS] });
    expect((await operator()).task.rounds[2]).toMatchObject({ unreported: { url: THEIRS.url } });
    const { task } = await integration();
    expect(task.rounds[2]).toMatchObject({ number: 3, report: null });
    expect(task.rounds[2]).not.toHaveProperty('unreported');
  });

  it('claims no unanswered request from the list of the other reviewer', async () => {
    const { store, poll, integration, operator } = await board();
    // The last round sent no report; our own review answered it and the pending request.
    await scanTransaction(store, config, (trx) => trx.deleteFrom('review_report').execute());
    const requested = {
      reviewRequests: [{ kind: 'user' as const, id: 'our-reviewer', asCodeOwner: false }],
    };
    await poll(OTHER_SOURCE, { ...requested, ownReviews: [] });
    expect((await operator()).task.why.waitsFor.text).toContain('ended without one');
    const merge = 'merge or close of o/own#5 (a human)';
    expect((await integration()).task.why.waitsFor.text).toBe(merge);
    await scanTransaction(store, config, (trx) =>
      trx.updateTable('turn').set({ closed_reason: 'moved' }).where('id', '=', 4).execute(),
    );
    expect((await operator()).review).toMatchObject({ due: 'request' });
    // What needs no review of ours stays.
    expect((await integration()).review).toMatchObject({
      due: null,
      verdict: null,
      requestedAt: '2026-11-04T05:00:00.000Z',
      roundRefusals: [],
    });
    await poll(OWN_SOURCE, requested);
    expect((await integration()).review).toEqual((await operator()).review);
  });

  it('says how the pull request ended without judging whether it was reviewed', async () => {
    const { store, poll, integration, operator } = await board();
    await scanTransaction(store, config, async (trx) => {
      await trx.deleteFrom('review_report').execute();
      await trx.updateTable('task').set({ column: 'done' }).where('id', '=', 2).execute();
      // The move the Board made on the other project's list, which has no review of ours.
      await emit(trx, 'task_moved', 'a', 2, '2026-11-04T07:30:00.000Z', {
        from: 'agent-review',
        to: 'done',
        reason: 'merged_before_review',
      });
    });
    const ended = async (read: typeof integration | typeof operator) =>
      (await read()).task.why.waitsFor.text;
    await poll(OTHER_SOURCE, { state: 'merged', ownReviews: [] });
    expect(await ended(operator)).toBe('nothing: o/own#5 ended (merged_before_review)');
    expect(await ended(integration)).toBe('nothing: o/own#5 ended (merged)');
    await poll(OTHER_SOURCE, { state: 'closed', ownReviews: [] });
    expect(await ended(integration)).toBe('nothing: o/own#5 ended (closed); a reopen returns it');
  });
});
