import {
  configSchema,
  err,
  ERRORS,
  EXIT_CODES,
  ok,
  type PollPrError,
  type PollPrResult,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { sampleRows } from '../store/sample-rows.ts';
import {
  AT,
  closeStores,
  entry,
  FEEDBACK,
  LATER,
  lastBlock,
  prFact,
  read,
  setup,
} from '../support/hold-pr.ts';

afterEach(closeStores);

const failure = (error: PollPrError): PollPrResult => err(error);

describe('the hold-time read of the pull request', () => {
  it.each([
    {
      name: 'a pull request GitHub reports missing',
      answer: ok({ status: 'not_found' as const, observedAt: AT }),
      code: 'pr_not_watchable',
      hint: '(not_found)',
    },
    {
      name: 'a pull request or field GitHub denies',
      answer: ok({ status: 'no_access' as const, observedAt: AT }),
      code: 'pr_unavailable',
      hint: "denies the Board's token access to Org/Repo#5",
    },
    {
      name: 'a link stored closed that the read shows closed',
      answer: read(prFact({ state: 'closed' })),
      storedClosed: true,
      code: 'pr_not_watchable',
      hint: 'is closed',
    },
    {
      name: 'a pull request the read shows merged',
      answer: read(prFact({ state: 'merged' })),
      code: 'pr_not_watchable',
      hint: 'is merged',
    },
    { name: 'no poller', answer: null, code: 'pr_unavailable', hint: 'cannot read' },
    {
      name: 'an unknown source',
      answer: failure({ kind: 'unknown_source', message: 'x' }),
      code: 'pr_unavailable',
      hint: '(unknown_source)',
    },
    {
      name: 'an unsupported source',
      answer: failure({ kind: 'unsupported', message: 'x' }),
      code: 'pr_unavailable',
      hint: '(unsupported)',
    },
    {
      name: 'a blind source',
      answer: failure({ kind: 'blind', reason: 'stale', message: 'x' }),
      code: 'pr_unavailable',
      hint: '(stale)',
    },
    {
      name: 'a timed-out read',
      answer: failure({ kind: 'timeout', message: 'x' }),
      code: 'pr_unavailable',
      hint: 'within 10 s',
    },
    {
      name: 'a throttled read',
      answer: failure({ kind: 'failed', adapterKind: 'throttled', retryAt: LATER, message: 'x' }),
      code: 'pr_unavailable',
      hint: `throttled until ${LATER}`,
    },
    {
      name: 'a failed read',
      answer: failure({ kind: 'failed', adapterKind: 'auth', message: 'x' }),
      code: 'pr_unavailable',
      hint: '(auth)',
    },
    {
      name: 'a stopping poller',
      answer: failure({ kind: 'stopped', message: 'x' }),
      code: 'pr_unavailable',
      hint: '(stopped)',
    },
  ] as const)('$name refuses with $code', async (row) => {
    const { answer, code, hint } = row;
    const b = await setup({ answer });
    if ('storedClosed' in row)
      await b.store.db.updateTable('link').set({ pr_open: 0 }).where('entity', '=', 'pr').execute();
    const before = await b.store.db.selectFrom('event').select('id').execute();
    const refused = b.hold();
    const error = (await refused.catch((caught: unknown) => caught)) as {
      code: string;
      hint: string;
    };
    expect(error.code).toBe(code);
    expect(ERRORS[code].exit).toBe(
      code === 'pr_unavailable' ? EXIT_CODES.notApplied : EXIT_CODES.refused,
    );
    expect(error.hint).toContain(hint);
    expect(b.calls).toHaveLength(answer === null ? 0 : 1);
    expect(await b.watches()).toEqual([]);
    expect((await b.blocks()).filter((row) => row.type === 'hold')).toEqual([]);
    expect(await b.store.db.selectFrom('event').select('id').execute()).toEqual(before);
    const commands = await b.store.db.selectFrom('command').selectAll().execute();
    expect(commands.filter((row) => row.operation === 'block.hold')).toEqual([]);
  });
});

describe('a reviews task', () => {
  const config = configSchema.parse({
    projects: [
      {
        id: 'board',
        tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
        repos: ['org/repo'],
        operatorGithubLogin: 'operator',
        spurProjects: [
          { name: 'worker', role: 'worker' },
          { name: 'rev', role: 'orchestrator' },
        ],
        flows: { reviews: { mode: 'on', orchestrator: 'rev' } },
      },
    ],
    digest: { tz: 'UTC' },
  });
  // Another author's pull request that asks the operator's login for a review.
  const pr = {
    author: 'dana',
    title: 'Some work',
    headBranch: 'some-work',
    ticketKeys: [],
    draft: false,
    foundBy: 'review' as const,
    reviewRequests: [{ kind: 'user' as const, id: 'operator', asCodeOwner: false }],
  };

  it("holds with a watch, and the author's reply ends it and rings the held turn's session", async () => {
    const b = await setup({ config, pr });
    const task = await b.store.db
      .selectFrom('task')
      .selectAll()
      .where('flow', '=', 'reviews')
      .executeTakeFirstOrThrow();
    // The orchestrator session took an agent-review turn.
    await b.store.db
      .insertInto('session_snapshot')
      .values({
        ...sampleRows.session_snapshot,
        id: 'rev-1',
        spur_project: 'rev',
        state: 'waiting',
        first_seen: AT,
        ended_at: null,
        end_reason: null,
        absent_since: null,
      })
      .execute();
    await b.store.db
      .insertInto('turn')
      .values({
        ...sampleRows.turn,
        task_id: task.id,
        column: task.column,
        epoch: task.column_epoch,
        role: 'orchestrator:agent-review',
        acked_by: 'agent:rev/rev-1',
        acked_at: AT,
        closed_at: null,
        closed_reason: null,
        cancel_confirmed_at: null,
      })
      .execute();

    const result = await b.hold(task.key, false, 'agent:rev/rev-1');
    expect(result.watch).toMatchObject({ kind: 'pr-comment', pr: 'Org/Repo#5' });
    await b.poll({ feedback: [...FEEDBACK, entry('201', LATER, { login: 'dana' })] });
    expect(await lastBlock(b)).toMatchObject({
      state: 'unblocked',
      outcome_reason: 'new reply in the pull request',
      addressee_role: 'orchestrator:agent-review',
    });
    expect(await b.watches()).toEqual([
      expect.objectContaining({ end_key: 'comment:201', end_author: 'dana' }),
    ]);
    const notices = await b.store.db
      .selectFrom('notification')
      .selectAll()
      .where('kind', '=', 'hold_comment')
      .execute();
    expect(notices).toEqual([
      expect.objectContaining({ role: 'orchestrator:agent-review', author_session: 'rev-1' }),
    ]);
  });
});
