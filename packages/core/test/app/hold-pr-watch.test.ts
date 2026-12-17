import {
  commentGateSchema,
  configSchema,
  err,
  ok,
  type PollPrResult,
  type PrFacts,
  type PrFeedback,
  type PrPoller,
  type TicketFacts,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { openTempStore } from '../support/store.ts';

const AT = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-01T10:05:00.000Z';
const EARLIER = '2026-12-01T09:00:00.000Z';
const TICKETS = 'github-issues:board:o/r';
const PRS = 'github:board:org/repo';
const KEY = 'o/r#9';
const PR_URL = 'https://github.com/Org/Repo/pull/5';
const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['org/repo'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'worker', role: 'worker' }],
    },
  ],
  digest: { tz: 'UTC' },
});

/** A comment or review on the pull request; `login` null for a deleted account. */
function entry(
  id: string,
  at: string,
  over: Partial<PrFeedback> & { login?: string | null; bot?: boolean } = {},
): PrFeedback {
  const { login = 'reviewer', bot = false, ...rest } = over;
  return {
    kind: 'comment',
    id,
    author: login === null ? null : { login, type: bot ? 'bot' : 'user' },
    postedAt: at,
    url: `${PR_URL}#issuecomment-${id}`,
    ...rest,
  };
}
// The newest entry is the agent's own question: the baseline takes any author.
const QUESTION = entry('100', AT, { login: 'operator' });
const FEEDBACK = [entry('90', EARLIER), QUESTION];

function prFact(over: Partial<PrFacts> = {}): PrFacts {
  return {
    repo: 'Org/Repo',
    number: 5,
    url: PR_URL,
    title: 'o/r#9 work',
    author: 'operator',
    headSha: 'a'.repeat(40),
    headBranch: 'o/r#9-work',
    state: 'open',
    draft: true,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [KEY],
    updatedAt: AT,
    feedback: FEEDBACK,
    ...over,
  };
}

function ticket(): TicketFacts {
  return {
    trackerId: TICKETS,
    id: 'node-9',
    key: KEY,
    title: 'A ticket',
    status: 'open',
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter: true,
    url: 'https://github.com/o/r/issues/9',
    updatedAt: AT,
  };
}

const read = (facts: PrFacts = prFact()): PollPrResult =>
  ok({ status: 'ok', facts, observedAt: AT });

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

/**
 * A board with task `o/r#9` and, unless `linked` is false, its draft pull request Org/Repo#5 read
 * by a poll; the registry's pull request poller answers `answer` (no poller when null).
 */
async function setup(options: { answer?: PollPrResult | null; linked?: boolean } = {}) {
  const { store } = openTempStore('core-hold-pr-watch-');
  stores.push(store);
  const clock = { now: () => Date.parse(AT) };
  const core = createObservationCore({ store, config, clock });
  const apply = createApply({ store, config, clock });
  const calls: Parameters<PrPoller['pollPr']>[] = [];
  let answer = options.answer === undefined ? read() : options.answer;
  let during: (() => Promise<void>) | undefined;
  const poller: PrPoller['pollPr'] = async (...args) => {
    calls.push(args);
    await during?.();
    return answer ?? read();
  };
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: new Map(),
    ...(options.answer === null ? {} : { prPoller: () => poller }),
  });
  const observe = (
    source: string,
    item:
      | { kind: 'pr'; facts: PrFacts }
      | {
          kind: 'ticket';
          facts: TicketFacts;
          comments?: { gate: ReturnType<typeof commentGateSchema.parse>; newest: null };
        },
  ) =>
    core.observe(source, {
      batch: { source, observedAt: LATER, complete: true, items: [item], entities: [] },
      effectiveComplete: true,
      state: { lastCompleteAt: LATER, gone: [] },
      outcomes: [],
    });
  await observe(TICKETS, { kind: 'ticket', facts: ticket() });
  if (options.linked !== false) await observe(PRS, { kind: 'pr', facts: prFact() });
  let keys = 0;
  return {
    store,
    calls,
    answer(next: PollPrResult) {
      answer = next;
    },
    during(hook: () => Promise<void>) {
      during = hook;
    },
    /** A later poll of the pull request with `over` applied. */
    poll: (over: Partial<PrFacts> = {}) =>
      observe(PRS, { kind: 'pr', facts: prFact({ updatedAt: LATER, ...over }) }),
    /** A poll of the ticket with its comments read. */
    pollTicket: () =>
      observe(TICKETS, {
        kind: 'ticket',
        facts: { ...ticket(), updatedAt: LATER },
        comments: { gate: commentGateSchema.parse('g2'), newest: null },
      }),
    /** Holds `task` with `--watch pr-comment`, or plain. */
    hold: (task = KEY, plain = false) =>
      apply(
        registry['block.hold'],
        {
          task,
          reason: "waiting for the reviewer's answer on the plan",
          ...(plain ? {} : { watch: 'pr-comment' as const }),
        },
        'operator',
        `hold-${String(++keys)}`,
      ),
    watches: () => store.db.selectFrom('block_pr_watch').selectAll().execute(),
    blocks: () => store.db.selectFrom('block').selectAll().orderBy('id').execute(),
  };
}

type Board = Awaited<ReturnType<typeof setup>>;
/** The newest hold block. */
const lastBlock = async (b: Board) =>
  (await b.blocks()).filter((row) => row.type === 'hold').at(-1);

describe('block.hold --watch pr-comment', () => {
  it('stores the watch with the newest entry of any author as baseline, draft included', async () => {
    const b = await setup();
    const result = await b.hold();
    expect(b.calls).toEqual([
      [PRS, { kind: 'pr', repo: 'Org/Repo', number: 5 }, { timeoutMs: 10_000 }],
    ]);
    expect(result.watch).toEqual({
      kind: 'pr-comment',
      pr: 'Org/Repo#5',
      newest: { author: 'operator', at: AT, url: QUESTION.url },
    });
    expect(await b.watches()).toEqual([
      {
        block_id: Number(result.block.id.slice(1)),
        repo: 'Org/Repo',
        number: 5,
        baseline_key: 'comment:100',
        baseline_at: AT,
        end_key: null,
        end_kind: null,
        end_state: null,
        end_author: null,
        end_at: null,
        end_url: null,
        end_pr_state: null,
        created_at: AT,
      },
    ]);
    expect(await b.store.db.selectFrom('block_watch').selectAll().execute()).toEqual([]);
  });

  it('answers the pull request URL as newest.url when the entry has none', async () => {
    const b = await setup({
      answer: read(prFact({ feedback: [{ ...QUESTION, kind: 'review', url: undefined }] })),
    });
    expect((await b.hold()).watch).toMatchObject({ newest: { url: PR_URL } });
    expect(await b.watches()).toEqual([expect.objectContaining({ baseline_key: 'review:100' })]);
  });

  it('answers a null newest for a pull request with no comment or review', async () => {
    const b = await setup({ answer: read(prFact({ feedback: [] })) });
    expect((await b.hold()).watch).toEqual({ kind: 'pr-comment', pr: 'Org/Repo#5', newest: null });
    expect(await b.watches()).toEqual([
      expect.objectContaining({ baseline_key: null, baseline_at: null }),
    ]);
  });

  it('a hold without a watch polls nothing', async () => {
    const b = await setup();
    const result = await b.hold(KEY, true);
    expect(result).not.toHaveProperty('watch');
    expect(b.calls).toEqual([]);
    expect(await b.watches()).toEqual([]);
  });

  const failed = (adapterKind: 'transient' | 'auth', retryAt?: string) =>
    err({ kind: 'failed' as const, adapterKind, message: 'x', retryAt });
  it.each([
    { name: 'no linked pull request', code: 'pr_not_watchable', hint: 'no active', linked: false },
    { name: 'only a conflict-state link', code: 'pr_not_watchable', hint: 'no active', edit: 'c' },
    { name: 'a closed linked pull request', code: 'pr_not_watchable', hint: 'not open', edit: 'x' },
    { name: 'a reviews task', code: 'pr_not_watchable', hint: 'reviews task', task: 'o/r#50' },
    {
      name: 'a pull request GitHub reports missing',
      code: 'pr_not_watchable',
      hint: 'not_found',
      answer: ok({ status: 'not_found' as const, observedAt: AT }),
    },
    {
      name: 'a pull request GitHub denies',
      code: 'pr_not_watchable',
      hint: 'no_access',
      answer: ok({ status: 'no_access' as const, observedAt: AT }),
    },
    {
      name: 'a pull request the read shows closed',
      code: 'pr_not_watchable',
      hint: 'is closed',
      answer: read(prFact({ state: 'closed' })),
    },
    {
      name: 'a pull request the read shows merged',
      code: 'pr_not_watchable',
      hint: 'is merged',
      answer: read(prFact({ state: 'merged' })),
    },
    { name: 'no poller', code: 'pr_unavailable', hint: 'cannot read', answer: null },
    {
      name: 'a timed-out read',
      code: 'pr_unavailable',
      hint: 'within 10 s',
      answer: err({ kind: 'timeout' as const, message: 'x' }),
    },
    {
      name: 'a throttled read',
      code: 'pr_unavailable',
      hint: `throttled until ${LATER}`,
      answer: failed('transient', LATER),
    },
    {
      name: 'a stale source',
      code: 'pr_unavailable',
      hint: '(stale)',
      answer: err({ kind: 'blind' as const, reason: 'stale' as const, message: 'x' }),
    },
    { name: 'a failed read', code: 'pr_unavailable', hint: '(auth)', answer: failed('auth') },
  ])('refuses with $code: $name', async ({ code, hint, linked, edit, task, answer }) => {
    const b = await setup({
      ...(answer === undefined ? {} : { answer }),
      ...(linked === undefined ? {} : { linked }),
    });
    if (edit !== undefined)
      await b.store.db
        .updateTable('link')
        .set(edit === 'c' ? { pr_state: 'conflict' } : { pr_open: 0 })
        .where('entity', '=', 'pr')
        .execute();
    if (task !== undefined)
      await b.store.db
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id: 50,
          project: 'board',
          tracker_kind: 'pr',
          tracker_id: task,
          key: task,
          membership: 'active',
          archive_reason: null,
          flow: 'reviews',
          position: 50,
        })
        .execute();
    const before = await b.store.db.selectFrom('event').select('id').execute();
    const refused = b.hold(task);
    await expect(refused).rejects.toMatchObject({ code });
    const error = (await refused.catch((caught: unknown) => caught)) as { hint: string };
    expect(error.hint).toContain(hint);
    if (code === 'pr_not_watchable' && answer === undefined) expect(b.calls).toEqual([]);
    expect(await b.watches()).toEqual([]);
    expect((await b.blocks()).filter((row) => row.type === 'hold')).toEqual([]);
    expect(await b.store.db.selectFrom('event').select('id').execute()).toEqual(before);
    const commands = await b.store.db.selectFrom('command').selectAll().execute();
    expect(commands.filter((row) => row.operation === 'block.hold')).toEqual([]);
  });

  it('refuses with pr_unavailable when the link changed during the read', async () => {
    const b = await setup();
    b.during(async () => {
      await b.store.db.updateTable('link').set({ number: 6 }).where('entity', '=', 'pr').execute();
    });
    await expect(b.hold()).rejects.toMatchObject({ code: 'pr_unavailable' });
    expect(await b.watches()).toEqual([]);
    expect(await b.blocks()).toEqual([]);
  });
});

describe('the poll of a watched pull request', () => {
  const review = (state?: PrFeedback['state']) =>
    entry('201', LATER, { kind: 'review', ...(state === undefined ? {} : { state }) });
  it.each([
    { name: 'a comment', reply: entry('201', LATER), kind: 'comment', state: null },
    { name: 'an approval', reply: review('approved'), kind: 'review', state: 'approved' },
    {
      name: 'a change request',
      reply: review('changes_requested'),
      kind: 'review',
      state: 'changes_requested',
    },
    { name: 'a commented review', reply: review('commented'), kind: 'review', state: 'commented' },
    { name: 'a dismissed review', reply: review('dismissed'), kind: 'review', state: 'dismissed' },
    { name: 'a review with no state', reply: review(), kind: 'review', state: null },
    {
      name: 'a thread reply',
      reply: {
        ...review('commented'),
        comments: [{ id: 'rc-1', threadId: 't-1', url: `${PR_URL}#discussion_r1` }],
      },
      kind: 'review',
      state: 'commented',
    },
    { name: 'a deleted account', reply: entry('201', LATER, { login: null }), kind: 'comment' },
  ])('ends the hold on $name', async ({ reply, kind, state }) => {
    const b = await setup();
    const { block } = await b.hold();
    await b.poll({ feedback: [...FEEDBACK, reply] });
    expect(await lastBlock(b)).toMatchObject({
      id: Number(block.id.slice(1)),
      state: 'unblocked',
      outcome: 'reason',
      outcome_reason: 'new reply in the pull request',
      unblocked_by: 'system',
      unblocked_at: LATER,
    });
    expect(await b.watches()).toEqual([
      expect.objectContaining({
        end_key: `${kind}:201`,
        end_kind: kind,
        end_state: state ?? null,
        end_author: reply.author?.login ?? null,
        end_at: LATER,
        end_url: reply.url,
        end_pr_state: 'open',
      }),
    ]);
    const events = await b.store.db.selectFrom('event').selectAll().execute();
    expect(events.filter((event) => event.kind === 'block_unblocked')).toHaveLength(1);
  });

  it('a reply at the baseline instant with another id ends it', async () => {
    const b = await setup();
    await b.hold();
    await b.poll({ feedback: [...FEEDBACK, entry('101', AT)] });
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: 'comment:101' })]);
  });

  it('closes on the oldest of several matches', async () => {
    const b = await setup();
    await b.hold();
    const late = entry('300', '2026-12-01T10:07:00.000Z');
    const early = entry('250', '2026-12-01T10:06:00.000Z', { kind: 'review', state: 'approved' });
    await b.poll({ feedback: [...FEEDBACK, late, early] });
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: 'review:250' })]);
  });

  it.each([
    {
      name: 'the agent login in upper case',
      over: { feedback: [...FEEDBACK, entry('201', LATER, { login: 'OPERATOR' })] },
    },
    { name: 'a bot', over: { feedback: [...FEEDBACK, entry('201', LATER, { bot: true })] } },
    {
      name: 'a reviewer-service status comment',
      over: {
        feedback: [...FEEDBACK, entry('201', LATER, { login: 'owner', statusComment: true })],
      },
    },
    { name: 'the baseline entry again', over: { feedback: FEEDBACK } },
    {
      name: 'an entry posted before the baseline',
      over: { feedback: [entry('80', EARLIER), ...FEEDBACK] },
    },
    {
      name: 'an edit of an older entry',
      over: { feedback: [{ ...entry('90', EARLIER), editedAt: LATER }, QUESTION] },
    },
    { name: 'a push', over: { headSha: 'b'.repeat(40) } },
    {
      name: 'a checks change',
      over: {
        checks: [{ name: 'ci', state: 'success' as const, completedAt: LATER }],
      },
    },
    { name: 'a draft toggle', over: { draft: false } },
  ])('keeps the hold on $name', async ({ over }) => {
    const b = await setup();
    await b.hold();
    await b.poll(over as Partial<PrFacts>);
    expect((await lastBlock(b))?.state).toBe('open');
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: null })]);
  });

  it('evaluates on a read with unchanged facts', async () => {
    // The scheduled poll stored the reply before the hold; the demand read the hold took did not
    // carry it yet. The next read of the same facts still ends the hold.
    const b = await setup();
    const replied = { feedback: [...FEEDBACK, entry('201', LATER)] };
    await b.poll(replied);
    await b.hold();
    await b.poll(replied);
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it('a ticket comment read leaves a pull request watch alone', async () => {
    const b = await setup();
    await b.hold();
    await b.pollTicket();
    expect((await lastBlock(b))?.state).toBe('open');
  });

  it('keeps watching the original pull request after a re-link', async () => {
    const b = await setup();
    await b.hold();
    await b.store.db.updateTable('link').set({ banned: 1 }).where('entity', '=', 'pr').execute();
    const reply = { feedback: [...FEEDBACK, entry('201', LATER)] };
    await b.poll({ number: 6, url: 'https://github.com/Org/Repo/pull/6', ...reply });
    expect((await lastBlock(b))?.state).toBe('open');
    await b.poll(reply);
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it('matches the repo in any letter case', async () => {
    const b = await setup();
    await b.hold();
    await b.poll({ repo: 'org/REPO', feedback: [...FEEDBACK, entry('201', LATER)] });
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it.each(['closed', 'merged'] as const)(
    'ends the hold when the pull request is %s',
    async (state) => {
      const b = await setup();
      await b.hold();
      await b.poll({ state });
      expect(await lastBlock(b)).toMatchObject({
        state: 'unblocked',
        outcome_reason: `pull request ${state}`,
      });
      expect(await b.watches()).toEqual([
        expect.objectContaining({ end_key: null, end_url: PR_URL, end_pr_state: state }),
      ]);
    },
  );
});
