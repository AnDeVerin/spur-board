import {
  commentGateSchema,
  configSchema,
  err,
  ok,
  type Config,
  type TicketComment,
  type TicketCommentReader,
  type TicketCommentResult,
  type TicketFacts,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createMembershipMutations,
  createObservationCore,
  createOperationRegistry,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { openTempStore } from '../support/store.ts';

const AT = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-01T10:05:00.000Z';
const GITHUB = 'github-issues:board:o/r';
const JIRA = 'jira:board';
const github = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'worker', role: 'worker' }],
    },
  ],
  digest: { tz: 'UTC' },
});
const jira = configSchema.parse({
  ...github,
  projects: [
    {
      ...github.projects[0],
      tracker: {
        type: 'jira',
        baseUrl: 'https://issues.example.test',
        jql: 'project = POL',
        doneStatuses: ['Done'],
        readyStatuses: ['Ready'],
        projectKeys: ['POL'],
      },
    },
  ],
});
const gate = (value: string) => commentGateSchema.parse(value);
const comment = (id: string, at: string, author: string | null = 'reporter'): TicketComment => ({
  id,
  author,
  at,
  url: `https://github.com/o/r/issues/9#issuecomment-${id}`,
  excerpt: `secret answer ${id}`,
});
const BASELINE = comment('100', AT, 'agent-login');
const okRead = (
  newest: TicketComment | null = BASELINE,
  ticketStatus = 'open',
): TicketCommentResult => ok({ status: 'ok', ticketStatus, gate: gate('g1'), newest });

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

function fact(over: Partial<TicketFacts> = {}): TicketFacts {
  return {
    trackerId: GITHUB,
    id: 'node-9',
    key: 'o/r#9',
    title: 'A ticket',
    status: 'open',
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter: true,
    url: 'https://github.com/o/r/issues/9',
    updatedAt: AT,
    ...over,
  };
}

/**
 * A board with one tracker task read by a poll, a registry whose newest-comment read answers
 * `read` (no reader at all when `read` is null) and records each call.
 */
async function setup(
  options: { config?: Config; facts?: TicketFacts[]; read?: TicketCommentResult | null } = {},
) {
  const config = options.config ?? github;
  const { store } = openTempStore('core-hold-watch-');
  stores.push(store);
  const clock = { now: () => Date.parse(AT) };
  const core = createObservationCore({ store, config, clock });
  const apply = createApply({ store, config, clock });
  const calls: Parameters<TicketCommentReader['newestComment']>[] = [];
  let answer = options.read === undefined ? okRead() : options.read;
  let during: (() => Promise<void>) | undefined;
  const reader: TicketCommentReader['newestComment'] = async (...args) => {
    calls.push(args);
    await during?.();
    return answer ?? okRead();
  };
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: new Map(),
    ...(options.read === null ? {} : { commentReader: () => reader }),
  });
  const source = config.projects[0]?.tracker.type === 'jira' ? JIRA : GITHUB;
  let keys = 0;
  const observe = (
    items: { facts: TicketFacts; comments?: { gate: string; newest: TicketComment | null } }[],
  ) =>
    core.observe(source, {
      batch: {
        source,
        observedAt: LATER,
        complete: true,
        items: items.map(({ facts, comments }) => ({
          kind: 'ticket' as const,
          facts,
          ...(comments === undefined
            ? {}
            : { comments: { gate: gate(comments.gate), newest: comments.newest } }),
        })),
        entities: [],
      },
      effectiveComplete: true,
      state: { lastCompleteAt: LATER, gone: [] },
      outcomes: [],
    });
  await observe((options.facts ?? [fact()]).map((facts) => ({ facts })));
  return {
    store,
    core,
    source,
    calls,
    observe,
    answer(next: TicketCommentResult) {
      answer = next;
    },
    during(hook: () => Promise<void>) {
      during = hook;
    },
    /** Holds `task`, with `--watch comment` unless `plain`. */
    hold: (task = 'o/r#9', plain = false) =>
      apply(
        registry['block.hold'],
        {
          task,
          reason: 'waiting for the reporter',
          ...(plain ? {} : { watch: 'comment' as const }),
        },
        'operator',
        `hold-${String(++keys)}`,
      ),
    add: (task: string) => apply(createMembershipMutations(config).add, { task }, 'operator'),
    watches: () => store.db.selectFrom('block_watch').selectAll().execute(),
    blocks: () => store.db.selectFrom('block').selectAll().orderBy('id').execute(),
  };
}

describe('block.hold --watch comment', () => {
  it.each([
    { name: 'GitHub', config: github, source: GITHUB, facts: fact(), key: 'o/r#9' },
    {
      name: 'Jira',
      config: jira,
      source: JIRA,
      facts: fact({ trackerId: JIRA, id: '10009', key: 'POL-9', status: 'Open' }),
      key: 'POL-9',
    },
  ])('opens a watched hold on $name', async ({ config, source, facts, key }) => {
    const b = await setup({ config, facts: [facts] });
    const first = await b.hold(key);
    const second = await b.hold(key);

    expect(b.calls).toEqual([
      [source, { kind: 'ticket', trackerId: source, id: facts.id, key }, { timeoutMs: 10_000 }],
      [source, { kind: 'ticket', trackerId: source, id: facts.id, key }, { timeoutMs: 10_000 }],
    ]);
    expect(await b.watches()).toEqual(
      [first, second].map(({ block }) => ({
        block_id: Number(block.id.slice(1)),
        gate: 'g1',
        baseline_id: '100',
        baseline_at: AT,
        comment_id: null,
        comment_author: null,
        comment_at: null,
        comment_url: null,
        comment_excerpt: null,
        created_at: AT,
      })),
    );
    expect((await b.blocks()).map((row) => [row.state, row.outcome_reason])).toEqual([
      ['unblocked', `replaced by ${second.block.id}`],
      ['open', null],
    ]);
  });

  it('a hold without a watch reads nothing', async () => {
    const b = await setup();
    const result = await b.hold('o/r#9', true);
    expect(result).not.toHaveProperty('watch');
    expect(result.block).toMatchObject({ type: 'hold', state: 'open' });
    expect(b.calls).toEqual([]);
    expect(await b.watches()).toEqual([]);
  });

  it('returns the newest comment, or null for a ticket with none', async () => {
    const b = await setup();
    expect((await b.hold()).watch).toEqual({
      kind: 'comment',
      newest: { author: 'agent-login', at: AT, url: BASELINE.url },
    });
    b.answer(okRead(null));
    expect((await b.hold()).watch).toEqual({ kind: 'comment', newest: null });
    expect((await b.watches()).at(-1)).toMatchObject({ baseline_id: null, baseline_at: null });
  });

  it.each([
    ['its newest comment', BASELINE],
    ['no comment read, as the adapter answers a closed issue', null],
  ])('refuses --watch comment on a closed GitHub issue with %s', async (_name, newest) => {
    const b = await setup({ read: okRead(newest, 'closed') });
    const refused = b.hold();
    await expect(refused).rejects.toMatchObject({ code: 'ticket_not_watchable' });
    const { hint } = (await refused.catch((error: unknown) => error)) as { hint: string };
    expect(hint).toContain('closed');
    expect(hint).toContain('board hold');
    expect(await b.watches()).toEqual([]);
    expect(await b.blocks()).toEqual([]);
  });

  it.each([
    { name: 'a reviews task', setupTask: 'reviews' as const, read: okRead() },
    { name: 'a pending include', setupTask: 'pending' as const, read: okRead() },
    {
      name: 'a ticket the tracker reports missing',
      setupTask: 'ticket' as const,
      read: ok({ status: 'not_found' as const }),
    },
    {
      name: 'a ticket the tracker denies',
      setupTask: 'ticket' as const,
      read: ok({ status: 'no_access' as const }),
    },
  ])('refuses --watch comment with ticket_not_watchable: $name', async ({ setupTask, read }) => {
    const b = await setup({ read });
    let task = 'o/r#9';
    if (setupTask === 'pending') {
      task = 'o/r#12';
      await b.add(task);
    } else if (setupTask === 'reviews') {
      task = 'o/r#50';
      await b.store.db
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id: 50,
          project: 'board',
          tracker_kind: 'pr',
          tracker_id: 'o/r#50',
          key: task,
          membership: 'active',
          archive_reason: null,
          flow: 'reviews',
          position: 50,
        })
        .execute();
    }
    const refused = b.hold(task);
    await expect(refused).rejects.toMatchObject({ code: 'ticket_not_watchable' });
    const { hint } = (await refused.catch((error: unknown) => error)) as { hint: string };
    expect(hint).toContain('board hold');
    expect(b.calls).toHaveLength(setupTask === 'ticket' ? 1 : 0);
    expect(await b.watches()).toEqual([]);
    expect((await b.blocks()).filter((row) => row.state === 'open')).toEqual([]);
  });

  it.each([
    {
      name: 'a failed read',
      read: err({ kind: 'failed' as const, adapterKind: 'transient' as const, message: 'x' }),
    },
    { name: 'a timed-out read', read: err({ kind: 'timeout' as const, message: 'x' }) },
    { name: 'a missing reader', read: null },
  ])('refuses with tracker_unavailable: $name', async ({ read }) => {
    const b = await setup({ read });
    await expect(b.hold()).rejects.toMatchObject({ code: 'tracker_unavailable' });
    expect(await b.watches()).toEqual([]);
    expect(await b.blocks()).toEqual([]);
  });

  it('refuses with tracker_unavailable when the ticket id changed during the read', async () => {
    const b = await setup();
    b.during(async () => {
      await b.store.db.updateTable('task').set({ tracker_id: 'node-10' }).execute();
    });
    await expect(b.hold()).rejects.toMatchObject({ code: 'tracker_unavailable' });
    expect(await b.watches()).toEqual([]);
    expect(await b.blocks()).toEqual([]);
  });
});

describe('the poll of a watched ticket', () => {
  it('context passes the gate of each open watch', async () => {
    const b = await setup();
    expect(await b.core.context(GITHUB)).not.toHaveProperty('commentWatches');
    await b.hold();
    expect((await b.core.context(GITHUB)).commentWatches).toEqual([
      { ref: { kind: 'ticket', trackerId: GITHUB, id: 'node-9', key: 'o/r#9' }, gate: 'g1' },
    ]);
    // A plain hold replaces the watched one and stops its watch.
    await b.hold('o/r#9', true);
    expect(await b.core.context(GITHUB)).not.toHaveProperty('commentWatches');
  });

  it.each([
    {
      name: 'GitHub: a listed open issue and a closed issue',
      config: github,
      source: GITHUB,
      facts: [fact(), fact({ id: 'node-10', key: 'o/r#10' })],
      changed: fact({ id: 'node-10', key: 'o/r#10', status: 'closed', updatedAt: LATER }),
    },
    {
      name: 'Jira: a ticket in the filter and one that left it',
      config: jira,
      source: JIRA,
      facts: [
        fact({ trackerId: JIRA, id: '10009', key: 'POL-9', status: 'Open' }),
        fact({ trackerId: JIRA, id: '10010', key: 'POL-10', status: 'Open' }),
      ],
      changed: fact({
        trackerId: JIRA,
        id: '10010',
        key: 'POL-10',
        status: 'Open',
        inFilter: false,
      }),
    },
  ])(
    'watches add no ticket to the poll context: $name',
    async ({ config, source, facts, changed }) => {
      const b = await setup({ config, facts });
      await b.observe([{ facts: changed }]);
      const before = (await b.core.context(source)).observe;
      // Watches written directly: a closed issue gets none through `block.hold`.
      const tasks = await b.store.db.selectFrom('task').select('id').execute();
      expect(tasks).toHaveLength(2);
      for (const task of tasks) {
        const block = await b.store.db
          .insertInto('block')
          .values({
            ...sampleRows.block,
            id: undefined,
            task_id: task.id,
            type: 'hold',
            state: 'open',
            outcome: null,
            outcome_reason: null,
            unblocked_by: null,
            unblocked_at: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await b.store.db
          .insertInto('block_watch')
          .values({
            ...sampleRows.block_watch,
            block_id: block.id,
            comment_id: null,
            comment_at: null,
          })
          .execute();
      }
      const after = await b.core.context(source);
      expect(after.observe).toEqual(before);
      expect(after.commentWatches).toHaveLength(2);
    },
  );

  it.each(['agent-login', 'reporter'])(
    'a newer comment ends the hold, whoever wrote it: %s',
    async (author) => {
      const b = await setup();
      const { block } = await b.hold();
      const newer = comment('101', LATER, author);
      await b.observe([
        { facts: fact({ updatedAt: LATER }), comments: { gate: 'g2', newest: newer } },
      ]);

      expect((await b.blocks()).at(-1)).toMatchObject({
        id: Number(block.id.slice(1)),
        state: 'unblocked',
        outcome: 'reason',
        outcome_reason: 'new comment in the ticket',
        unblocked_by: 'system',
        unblocked_at: LATER,
      });
      expect(await b.watches()).toEqual([
        expect.objectContaining({
          gate: 'g2',
          comment_id: '101',
          comment_author: author,
          comment_at: LATER,
          comment_url: newer.url,
          comment_excerpt: newer.excerpt,
        }),
      ]);
      const events = await b.store.db.selectFrom('event').selectAll().execute();
      expect(events.filter((event) => event.kind === 'block_unblocked')).toHaveLength(1);
      // The comment text stays on the watch row: never in the journal or the ticket snapshot.
      expect(JSON.stringify(events)).not.toContain('secret answer');
      const snapshots = await b.store.db.selectFrom('ticket_snapshot').selectAll().execute();
      expect(JSON.stringify(snapshots)).not.toContain('secret answer');
      const items = await b.store.db.selectFrom('operator_item').selectAll().execute();
      expect(JSON.stringify(items)).not.toContain('secret answer');
      expect((await b.core.context(GITHUB)).commentWatches).toBeUndefined();
    },
  );

  it('an unchanged newest keeps the hold and stores the gate', async () => {
    const b = await setup();
    await b.hold();
    // An edit of the baseline comment, or a label change: the gate moved, the newest did not.
    await b.observe([
      {
        facts: fact({ updatedAt: LATER, labels: ['board', 'x'] }),
        comments: { gate: 'g2', newest: { ...BASELINE, excerpt: 'edited' } },
      },
    ]);
    expect((await b.blocks()).at(-1)?.state).toBe('open');
    expect(await b.watches()).toEqual([expect.objectContaining({ gate: 'g2', comment_id: null })]);
  });

  it.each([
    { name: 'an older comment', newest: comment('90', '2026-12-01T09:00:00.000Z') },
    { name: 'no comment at all', newest: null },
  ])('a newest older than the baseline keeps the hold: $name', async ({ newest }) => {
    const b = await setup();
    await b.hold();
    await b.observe([{ facts: fact({ updatedAt: LATER }), comments: { gate: 'g3', newest } }]);
    expect((await b.blocks()).at(-1)?.state).toBe('open');
    expect(await b.watches()).toEqual([expect.objectContaining({ gate: 'g3', comment_id: null })]);
  });

  it('a ticket read without comments, as after a failed comment read, stores no gate', async () => {
    const b = await setup();
    await b.hold();
    await b.observe([{ facts: fact({ updatedAt: LATER, status: 'open' }) }]);
    expect((await b.blocks()).at(-1)?.state).toBe('open');
    expect(await b.watches()).toEqual([expect.objectContaining({ gate: 'g1' })]);
  });

  it('a comment at the baseline time with another id ends the hold', async () => {
    const b = await setup();
    await b.hold();
    await b.observe([{ facts: fact(), comments: { gate: 'g2', newest: comment('102', AT) } }]);
    expect((await b.blocks()).at(-1)?.state).toBe('unblocked');
  });

  // The Board stops reading a closed issue in the filter, but still reads one outside it.
  it.each([
    { inFilter: true, read: 0 },
    { inFilter: false, read: 1 },
  ])(
    'a watched issue closed after the hold opens keeps the hold, in filter $inFilter',
    async ({ inFilter, read }) => {
      const b = await setup();
      await b.hold();
      await b.observe([
        {
          facts: fact({ status: 'closed', updatedAt: LATER, inFilter }),
          comments: { gate: 'g2', newest: BASELINE },
        },
      ]);
      expect((await b.blocks()).at(-1)?.state).toBe('open');
      const context = await b.core.context(GITHUB);
      expect(context.observe.tickets).toHaveLength(read);
      expect(context.commentWatches).toHaveLength(1);
    },
  );

  it('applies no comment read to a task that has no open watch', async () => {
    const b = await setup();
    await b.hold('o/r#9', true);
    await b.observe([{ facts: fact(), comments: { gate: 'g2', newest: comment('101', LATER) } }]);
    expect((await b.blocks()).at(-1)?.state).toBe('open');
    expect(await b.watches()).toEqual([]);
  });
});
