import {
  configSchema,
  type ActorId,
  type PrFacts,
  type SessionFacts,
  type TicketFacts,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CommandError,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  getStatus,
  type Store,
} from '../../src/index.ts';
import { dispatchOperation } from '../../src/app/operations.ts';
import { openTempStore } from '../support/store.ts';

const at = '2026-11-05T00:00:00.000Z';
const clock = { now: () => Date.parse(at) };
const task = 'o/r#9';
const prUrl = (n: number) => `https://github.com/o/r/pull/${String(n)}`;
const defaultConfig = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [
        { name: 'worker', role: 'worker' },
        { name: 'ops', role: 'operator' },
      ],
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});
const config = defaultConfig;
const stores: Store[] = [];

async function expectConflict(action: Promise<unknown>, blocking: string): Promise<void> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(CommandError);
    if (error instanceof CommandError) {
      expect(error.code).toBe('link_conflict');
      expect(error.hint).toContain(blocking);
    }
    return;
  }
  throw new Error('Expected a link conflict');
}

function prFact(number: number, state: PrFacts['state'] = 'open'): PrFacts {
  return {
    repo: 'o/r',
    number,
    url: prUrl(number),
    title: `${task} work`,
    author: 'worker',
    headSha: 'a'.repeat(40),
    headBranch: `${task}-work`,
    state,
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [task],
    updatedAt: at,
  };
}

function sessionFact(id: string): SessionFacts {
  return {
    id,
    spurProject: 'worker',
    branch: `${task}-work`,
    pr: null,
    links: { 'board-worker': 'https://github.com/o/r/issues/9' },
    lifecycle: 'running',
    health: 'working',
    healthSince: at,
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
  };
}

function ticketFact(): TicketFacts {
  return {
    trackerId: 'github-issues:board:o/r',
    id: 'node-9',
    key: task,
    title: 'Canonical task',
    status: 'open',
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter: true,
    url: 'https://github.com/o/r/issues/9',
    updatedAt: at,
  };
}

async function setup(config = defaultConfig, key = task) {
  const store = openTempStore('board-links-').store;
  stores.push(store);
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: new Map(),
    prPoller: () => (_source, ref) =>
      Promise.resolve({
        ok: true,
        value: { status: 'ok', facts: prFact(ref.number), observedAt: at },
      }),
  });
  const core = createObservationCore({ store, config, clock });
  const call = (
    id: 'link.add' | 'link.remove',
    input: unknown,
    actor: ActorId = 'operator',
    key?: string,
  ) => dispatchOperation({ store, config, clock, registry }, id, input, actor, key);
  await dispatchOperation(
    { store, config, clock, registry },
    'task.add',
    { task: key },
    'operator',
    'add-9',
  );
  const observe = async (
    source: string,
    item:
      | { kind: 'pr'; facts: PrFacts }
      | { kind: 'session'; facts: SessionFacts }
      | { kind: 'ticket'; facts: TicketFacts },
  ) => {
    await core.observe(source, {
      batch: { source, observedAt: at, complete: true, items: [item], entities: [] },
      effectiveComplete: true,
      state: { lastCompleteAt: at, gone: [] },
      outcomes: [],
    });
  };
  return { store, registry, core, call, observe };
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

describe('manual task links', () => {
  it.each([
    { case: 'plain', session: 'worker-1' },
    { case: 'slash', session: 'worker/1' },
    { case: 'colon', session: 'worker:1' },
    { case: 'space', session: 'worker 1' },
    { case: 'unicode', session: 'worker-λ' },
    { case: 'whitespace', session: ' ' },
    { case: 'maximum length', session: 'w'.repeat(256) },
  ])(
    'keeps a manually linked $case ID visible in compact and detailed status',
    async ({ session }) => {
      const { store, call } = await setup();
      await expect(
        call(
          'link.add',
          { mode: 'session', task, session, reason: 'Link before observation.' },
          'operator',
          'manual-session',
        ),
      ).resolves.toEqual({ task, target: session });
      expect(
        await store.db
          .selectFrom('link')
          .select(['session_id', 'banned'])
          .where('entity', '=', 'session')
          .execute(),
      ).toEqual([{ session_id: session, banned: 0 }]);
      expect(await store.db.selectFrom('session_snapshot').select('id').execute()).toEqual([]);
      // Rebuild the reader so the overview covers persisted links, without an adapter observation.
      const registry = createOperationRegistry({ config, clock, completeSince: new Map() });
      const query = createQuery({ store, config, clock });
      for (const detail of [false, true]) {
        const result = await query(registry['status.get'], { detail }, 'operator');
        expect(result.tasks.find((row) => row.key === task)?.links.sessions).toEqual([
          { id: session },
        ]);
      }
    },
  );

  it('names the session source of each task.get session link and session', async () => {
    const config = configSchema.parse({
      ...defaultConfig,
      adapters: {
        sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
      },
      projects: defaultConfig.projects.map((project) => ({
        ...project,
        spurProjects: [
          ...project.spurProjects,
          { name: 'remote', role: 'worker', sessionSource: 'provider' },
        ],
      })),
    });
    const { store, registry, call, observe } = await setup(config);
    const reason = 'Link before observation.';
    await call('link.add', { mode: 'session', task, session: 'prov-7', reason }, 'operator', 'p7');
    await call(
      'link.add',
      { mode: 'session', task, session: 'worker-1', reason },
      'operator',
      'w1',
    );
    await observe('sessions:provider', {
      kind: 'session',
      facts: { ...sessionFact('prov-8'), spurProject: 'remote' },
    });
    const detail = (await dispatchOperation(
      { store, config, clock, registry },
      'task.get',
      { task },
      'operator',
    )) as {
      links: { kind: string; ref: string; source?: string }[];
      sessions: { id: string; source?: string }[];
    };
    // prov-7 has no snapshot: its id names its source; Spur's worker-1 carries no source key.
    expect(detail.links.map((link) => [link.kind, link.ref, link.source])).toEqual([
      ['session', 'prov-7', 'sessions:provider'],
      ['session', 'worker-1', undefined],
      ['session', 'prov-8', 'sessions:provider'],
    ]);
    expect(detail.links[1]).not.toHaveProperty('source');
    expect(detail.sessions.map((session) => [session.id, session.source])).toEqual([
      ['prov-8', 'sessions:provider'],
    ]);
  });

  it.each([false, true])(
    'demotes an unknown manual worker when orchestrator facts arrive, banned=%s',
    async (banned) => {
      const config = configSchema.parse({
        ...defaultConfig,
        projects: defaultConfig.projects.map((project) => ({
          ...project,
          spurProjects: [...project.spurProjects, { name: 'conductor', role: 'orchestrator' }],
        })),
      });
      const { store, call, observe } = await setup(config);
      const input = { mode: 'session', task, session: 'conductor-1', reason: 'Assigned work' };
      await call('link.add', input);
      const before = await store.db
        .selectFrom('link')
        .selectAll()
        .where('session_id', '=', 'conductor-1')
        .executeTakeFirstOrThrow();
      expect(before.role).toBe('worker');
      if (banned) await call('link.remove', input);
      await observe('spur', {
        kind: 'session',
        facts: { ...sessionFact('conductor-1'), spurProject: 'conductor' },
      });
      expect(
        await store.db
          .selectFrom('link')
          .selectAll()
          .where('id', '=', before.id)
          .executeTakeFirst(),
      ).toEqual({
        ...before,
        role: 'other',
        banned: banned ? 1 : 0,
      });
      await call('link.add', input);
      expect(
        await store.db
          .selectFrom('link')
          .select(['id', 'role', 'banned'])
          .where('session_id', '=', 'conductor-1')
          .executeTakeFirst(),
      ).toEqual({ id: before.id, role: 'other', banned: 0 });
    },
  );

  it('uses other for known orchestrator explicit labels and manual insertion even with no worker', async () => {
    const config = configSchema.parse({
      ...defaultConfig,
      projects: defaultConfig.projects.map((project) => ({
        ...project,
        spurProjects: [...project.spurProjects, { name: 'conductor', role: 'orchestrator' }],
      })),
    });
    const { store, call, observe } = await setup(config);
    for (const [id, links] of [
      ['explicit', sessionFact('x').links],
      ['manual', {}],
    ] as const)
      await observe('spur', {
        kind: 'session',
        facts: { ...sessionFact(id), spurProject: 'conductor', links },
      });
    await call('link.add', { mode: 'session', task, session: 'manual', reason: 'Assign' });
    expect(
      await store.db
        .selectFrom('link')
        .select(['session_id', 'role'])
        .where('entity', '=', 'session')
        .orderBy('id')
        .execute(),
    ).toEqual([
      { session_id: 'explicit', role: 'other' },
      { session_id: 'manual', role: 'other' },
    ]);
  });

  it.each(['observation', 'manual'] as const)(
    'demotes existing worker links after a role change through %s even when facts do not change',
    async (mode) => {
      const { store, observe, call } = await setup();
      const facts = sessionFact('worker-1');
      await observe('spur', { kind: 'session', facts });
      await call('link.add', { mode: 'session', task, session: facts.id, reason: 'Assign' });
      const before = await store.db
        .selectFrom('link')
        .selectAll()
        .where('session_id', '=', facts.id)
        .executeTakeFirstOrThrow();
      const updated = configSchema.parse({
        ...defaultConfig,
        projects: defaultConfig.projects.map((project) => ({
          ...project,
          spurProjects: project.spurProjects.map((spur) =>
            spur.name === 'worker' ? { ...spur, role: 'orchestrator' } : spur,
          ),
        })),
      });
      if (mode === 'manual') {
        const registry = createOperationRegistry({
          config: updated,
          clock,
          completeSince: new Map(),
        });
        await dispatchOperation(
          { store, config: updated, clock, registry },
          'link.add',
          { mode: 'session', task, session: facts.id, reason: 'Confirm' },
          'operator',
        );
      } else {
        const core = createObservationCore({ store, config: updated, clock });
        await core.observe('spur', {
          batch: {
            source: 'spur',
            observedAt: at,
            complete: true,
            items: [{ kind: 'session', facts }],
            entities: [],
          },
          effectiveComplete: true,
          state: { lastCompleteAt: at, gone: [] },
          outcomes: [],
        });
      }
      expect(
        await store.db
          .selectFrom('link')
          .selectAll()
          .where('id', '=', before.id)
          .executeTakeFirst(),
      ).toEqual({ ...before, role: 'other' });
    },
  );

  it('keeps a manual PR and session through matching observations', async () => {
    const { store, call, observe } = await setup();
    await call(
      'link.add',
      { mode: 'pr', task, pr: prUrl(7), reason: 'Earlier work.' },
      'operator',
      'link-pr-7',
    );
    await call(
      'link.add',
      { mode: 'session', task, session: 'worker-1', reason: 'Started early.' },
      'operator',
      'link-session',
    );
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7) });
    await observe('spur', { kind: 'session', facts: sessionFact('worker-1') });
    const links = await store.db
      .selectFrom('link')
      .select(['entity', 'source', 'banned'])
      .orderBy('id')
      .execute();
    expect(links).toEqual([
      { entity: 'pr', source: 'manual', banned: 0 },
      { entity: 'session', source: 'manual', banned: 0 },
    ]);
  });

  it('keeps operator-removed automatic matches banned after observation', async () => {
    const { store, call, observe } = await setup();
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7) });
    await observe('spur', { kind: 'session', facts: sessionFact('worker-1') });
    await call(
      'link.remove',
      { mode: 'pr', task, pr: prUrl(7), reason: 'Wrong PR.' },
      'operator',
      'unlink-pr',
    );
    await call(
      'link.remove',
      { mode: 'session', task, session: 'worker-1', reason: 'Wrong session.' },
      'operator',
      'unlink-session',
    );
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7) });
    await observe('spur', { kind: 'session', facts: sessionFact('worker-1') });
    const links = await store.db
      .selectFrom('link')
      .select(['entity', 'banned'])
      .orderBy('id')
      .execute();
    expect(links).toEqual([
      { entity: 'pr', banned: 1 },
      { entity: 'session', banned: 1 },
    ]);
  });

  it('matches mixed-case observed PRs when manually linked and unlinked', async () => {
    const { store, call, observe } = await setup();
    const facts = { ...prFact(7), repo: 'O/R', url: 'https://github.com/O/R/pull/7' };
    await observe('github:board:o/r', { kind: 'pr', facts });
    await call('link.add', { mode: 'pr', task, pr: prUrl(7), reason: 'Confirm PR.' });
    expect(await store.db.selectFrom('link').select('id').execute()).toHaveLength(1);
    const status = await getStatus(
      { store, config, clock, completeSince: new Map() },
      { detail: true },
    );
    expect(status.tasks[0]?.prs).toHaveLength(1);
    expect(status.unlinkedPrs).toHaveLength(0);
    await call('link.remove', { mode: 'pr', task, pr: prUrl(7), reason: 'Wrong PR.' });
    await observe('github:board:o/r', { kind: 'pr', facts });
    expect(await store.db.selectFrom('link').select(['repo', 'banned']).execute()).toEqual([
      { repo: 'O/R', banned: 1 },
    ]);
    expect(await store.db.selectFrom('pr_snapshot').select('repo').execute()).toEqual([
      { repo: 'O/R' },
    ]);
  });

  it('bans a session only for the named task', async () => {
    const { store, registry, call, observe } = await setup();
    await call('link.remove', {
      mode: 'session',
      task,
      session: 'worker-1',
      reason: 'Wrong task.',
    });
    await dispatchOperation(
      { store, config, clock, registry },
      'task.add',
      { task: 'o/r#10' },
      'operator',
      'add-10',
    );
    const facts = sessionFact('worker-1');
    await observe('spur', {
      kind: 'session',
      facts: { ...facts, links: { 'board-worker': 'https://github.com/o/r/issues/10' } },
    });
    expect(
      await store.db
        .selectFrom('link')
        .select(['task_id', 'session_id', 'banned'])
        .orderBy('task_id')
        .execute(),
    ).toEqual([
      { task_id: 1, session_id: 'worker-1', banned: 1 },
      { task_id: 2, session_id: 'worker-1', banned: 0 },
    ]);
  });

  it('refuses a second open PR, allows a closed replacement, and blocks replacement after merge', async () => {
    const { store, call, observe } = await setup();
    await call(
      'link.add',
      { mode: 'pr', task, pr: prUrl(7), reason: 'First PR.' },
      'operator',
      'first-pr',
    );
    await expectConflict(
      call(
        'link.add',
        { mode: 'pr', task, pr: prUrl(8), reason: 'Another PR.' },
        'operator',
        'second-pr',
      ),
      'o/r#7',
    );
    expect(await store.db.selectFrom('link').select('number').execute()).toEqual([{ number: 7 }]);
    expect(
      await store.db.selectFrom('event').select('id').where('kind', '=', 'link_added').execute(),
    ).toHaveLength(1);
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'closed') });
    await call(
      'link.add',
      { mode: 'pr', task, pr: prUrl(8), reason: 'Replacement.' },
      'operator',
      'replacement-pr',
    );
    expect(
      await store.db
        .selectFrom('link')
        .select(['number', 'banned', 'pr_open'])
        .orderBy('number')
        .execute(),
    ).toEqual([
      { number: 7, banned: 0, pr_open: 0 },
      { number: 8, banned: 0, pr_open: 1 },
    ]);
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'merged') });
    await observe('github-issues:board:o/r', {
      kind: 'ticket',
      facts: { ...ticketFact(), status: 'closed' },
    });
    await expectConflict(
      call(
        'link.add',
        { mode: 'pr', task, pr: prUrl(10), reason: 'Late replacement.' },
        'operator',
        'after-merge',
      ),
      'merged',
    );
  });

  it('links a follow-up PR after a merge while the ticket is open', async () => {
    const { store, call, observe } = await setup();
    await observe('github-issues:board:o/r', { kind: 'ticket', facts: ticketFact() });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'merged') });
    await call(
      'link.add',
      { mode: 'pr', task, pr: prUrl(8), reason: 'The ticket needs a second PR.' },
      'operator',
      'follow-up',
    );
    expect(
      await store.db
        .selectFrom('link')
        .select(['number', 'banned'])
        .where('entity', '=', 'pr')
        .orderBy('number')
        .execute(),
    ).toEqual([
      { number: 7, banned: 0 },
      { number: 8, banned: 0 },
    ]);
  });

  it('links a new PR to a reopened task whose merged PR is below the floor', async () => {
    const { store, call, observe } = await setup();
    const tracker = 'github-issues:board:o/r';
    await observe(tracker, { kind: 'ticket', facts: ticketFact() });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'merged') });
    await observe(tracker, { kind: 'ticket', facts: { ...ticketFact(), status: 'closed' } });
    await observe(tracker, { kind: 'ticket', facts: ticketFact() });
    expect(
      await store.db
        .selectFrom('link')
        .select('number')
        .where('reopen_hidden_at', 'is not', null)
        .execute(),
    ).toEqual([{ number: 7 }]);

    await call(
      'link.add',
      { mode: 'pr', task, pr: prUrl(8), reason: 'The reopened ticket needs a new PR.' },
      'operator',
      'after-reopen',
    );
    expect(
      await store.db
        .selectFrom('link')
        .select('number')
        .where('entity', '=', 'pr')
        .orderBy('id')
        .execute(),
    ).toEqual([{ number: 7 }, { number: 8 }]);
  });

  it('restores a reopened manual PR ahead of an automatic open match', async () => {
    const { store, call, observe } = await setup();
    await call('link.add', { mode: 'pr', task, pr: prUrl(7), reason: 'Manual choice.' });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'closed') });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(8) });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7) });
    expect(
      await store.db
        .selectFrom('link')
        .select(['number', 'pr_state', 'source', 'pr_open'])
        .orderBy('number')
        .execute(),
    ).toEqual([
      { number: 7, pr_state: 'active', source: 'manual', pr_open: 1 },
      { number: 8, pr_state: 'conflict', source: 'branch', pr_open: 1 },
    ]);
  });

  it('reports an archived task before a merged PR conflict', async () => {
    const { store, call, observe } = await setup();
    await call('link.add', { mode: 'pr', task, pr: prUrl(7), reason: 'Original PR.' });
    await observe('github:board:o/r', { kind: 'pr', facts: prFact(7, 'merged') });
    await store.transaction((trx) =>
      trx.updateTable('task').set({ membership: 'archived' }).where('key', '=', task).execute(),
    );

    await expect(
      call('link.add', { mode: 'pr', task, pr: prUrl(8), reason: 'Later PR.' }),
    ).rejects.toMatchObject({ code: 'task_archived' });
    expect(await store.db.selectFrom('link').select('number').execute()).toEqual([{ number: 7 }]);
  });

  it('shows separate ticket links and records actor, reason, and idempotent replay', async () => {
    const { store, registry, call, core, observe } = await setup();
    await observe('github-issues:board:o/r', { kind: 'ticket', facts: ticketFact() });
    const beforeTask = await store.db
      .selectFrom('task')
      .select(['key', 'tracker_id', 'membership'])
      .executeTakeFirst();
    const beforeTicket = await store.db
      .selectFrom('ticket_snapshot')
      .selectAll()
      .executeTakeFirst();
    const input = { mode: 'ticket', task, ticket: 'o/r#10', reason: 'Related ticket.' };
    const first = await call('link.add', input, 'agent:ops/desk-1', 'ticket-link');
    expect(await call('link.add', input, 'agent:ops/desk-1', 'ticket-link')).toEqual(first);
    await expect(
      call('link.add', { ...input, reason: 'Changed.' }, 'agent:ops/desk-1', 'ticket-link'),
    ).rejects.toMatchObject({ code: 'idempotency_key_mismatch' });
    const detail = (await dispatchOperation(
      { store, config, clock, registry },
      'task.get',
      { task },
      'operator',
    )) as { task: { key: string }; links: unknown[] };
    expect(detail.task.key).toBe(task);
    expect(detail.links).toEqual([{ kind: 'ticket', ref: 'o/r#10', role: null }]);
    const status = await getStatus(
      { store, config, clock, completeSince: core.completeSince },
      { detail: true },
    );
    expect(status.tasks[0]?.ticket?.key).toBe(task);
    expect(status.tasks[0]?.ticket?.status).toBe('open');
    expect(status.tasks[0]?.links.ticket).toBe('https://github.com/o/r/issues/9');
    const event = await store.db
      .selectFrom('event')
      .selectAll()
      .where('kind', '=', 'link_added')
      .execute();
    expect(event).toHaveLength(1);
    expect(event[0]).toMatchObject({
      actor: 'agent',
      actor_ref: JSON.stringify({ project: 'ops', session: 'desk-1' }),
    });
    expect(JSON.parse(event[0]?.payload ?? '{}')).toMatchObject({
      entity: 'ticket',
      ticket: 'o/r#10',
      reason: 'Related ticket.',
    });
    const history = (await dispatchOperation(
      { store, config, clock, registry },
      'task.history',
      { task },
      'operator',
    )) as { events: { summary: string; actor: string }[] };
    expect(
      history.events.some(
        (entry) => entry.actor === 'agent:ops/desk-1' && entry.summary.includes('Related ticket.'),
      ),
    ).toBe(true);
    await call(
      'link.remove',
      { ...input, reason: 'No longer related.' },
      'operator',
      'ticket-unlink',
    );
    const after = (await dispatchOperation(
      { store, config, clock, registry },
      'task.get',
      { task },
      'operator',
    )) as { links: unknown[] };
    expect(after.links).toEqual([]);
    expect(
      await store.db
        .selectFrom('task')
        .select(['key', 'tracker_id', 'membership'])
        .executeTakeFirst(),
    ).toEqual(beforeTask);
    expect(await store.db.selectFrom('ticket_snapshot').selectAll().executeTakeFirst()).toEqual(
      beforeTicket,
    );
  });

  it('uses one ticket link for short and full GitHub issue keys', async () => {
    const { store, registry, call } = await setup();
    const short = { mode: 'ticket', task, ticket: 'r#10', reason: 'Related ticket.' };
    const full = { ...short, ticket: 'o/r#10' };

    expect(await call('link.add', short)).toMatchObject({ target: 'o/r#10' });
    await call('link.add', full);
    await call('link.add', { ...full, ticket: 'O/R#10' });
    expect(await store.db.selectFrom('link').select(['ticket_key', 'banned']).execute()).toEqual([
      { ticket_key: 'o/r#10', banned: 0 },
    ]);
    const linked = (await dispatchOperation(
      { store, config, clock, registry },
      'task.get',
      { task },
      'operator',
    )) as { links: unknown[] };
    expect(linked.links).toEqual([{ kind: 'ticket', ref: 'o/r#10', role: null }]);

    await call('link.remove', { ...full, reason: 'No longer related.' });
    expect(await store.db.selectFrom('link').select(['ticket_key', 'banned']).execute()).toEqual([
      { ticket_key: 'o/r#10', banned: 1 },
    ]);
    const detail = (await dispatchOperation(
      { store, config, clock, registry },
      'task.get',
      { task },
      'operator',
    )) as { links: unknown[] };
    expect(detail.links).toEqual([]);
    const history = (await dispatchOperation(
      { store, config, clock, registry },
      'task.history',
      { task },
      'operator',
    )) as { events: { summary: string }[] };
    expect(history.events.filter((event) => event.summary.includes('ticket o/r#10'))).toHaveLength(
      2,
    );
  });

  it('denies a worker with the operator-only hint and no link effect', async () => {
    const { store, call } = await setup();
    await expect(
      call(
        'link.add',
        { mode: 'session', task, session: 'worker-1', reason: 'Try.' },
        'agent:worker/worker-1',
        'worker-link',
      ),
    ).rejects.toMatchObject({ code: 'forbidden', hint: 'Allowed role: operator.' });
    expect(await store.db.selectFrom('link').selectAll().execute()).toEqual([]);
  });
});

describe('PRs found for review', () => {
  const prLinks = (store: Store) =>
    store.db
      .selectFrom('link')
      .innerJoin('task', 'task.id', 'link.task_id')
      .select(['task.key', 'link.number'])
      .where('link.entity', '=', 'pr')
      .orderBy('link.number')
      .execute();

  it('never links a review-found PR to the task of its key, and links the same PR found by author', async () => {
    const { store, observe } = await setup();
    await observe('github:board:o/r', { kind: 'pr', facts: { ...prFact(7), foundBy: 'review' } });
    expect(await prLinks(store)).toEqual([]);
    const status = await getStatus(
      { store, config, clock, completeSince: new Map() },
      { detail: true },
    );
    expect(status.unlinkedPrs).toEqual([{ ...prFact(7), foundBy: 'review' }]);
    await observe('github:board:o/r', { kind: 'pr', facts: { ...prFact(7), foundBy: 'author' } });
    expect(await prLinks(store)).toEqual([{ key: task, number: 7 }]);
  });

  it('does not link a review-found PR to a task added after it, but links an author PR', async () => {
    const { store, registry, observe } = await setup();
    const later = 'o/r#10';
    await observe('github:board:o/r', {
      kind: 'pr',
      facts: { ...prFact(8), ticketKeys: [later], foundBy: 'review' },
    });
    await observe('github:board:o/r', {
      kind: 'pr',
      facts: { ...prFact(11), ticketKeys: [later], foundBy: 'author' },
    });
    expect(await prLinks(store)).toEqual([]);
    await dispatchOperation(
      { store, config, clock, registry },
      'task.add',
      { task: later },
      'operator',
      'add-10',
    );
    expect(await prLinks(store)).toEqual([{ key: later, number: 11 }]);
  });

  it.each(['github-issues', 'jira'] as const)(
    'refuses to link and to unlink the PR of a reviews task, and writes nothing (%s)',
    async (tracker) => {
      const key = tracker === 'jira' ? 'PROJ-9' : task;
      const both = configSchema.parse({
        ...defaultConfig,
        projects: defaultConfig.projects.map((project) => ({
          ...project,
          flows: { reviews: { mode: 'on' } },
          ...(tracker === 'github-issues'
            ? {}
            : {
                tracker: {
                  type: 'jira',
                  baseUrl: 'https://jira.example.test',
                  projectKeys: ['PROJ'],
                  jql: 'project = PROJ',
                  doneStatuses: ['Done'],
                  readyStatuses: ['Ready'],
                },
              }),
        })),
      });
      const { store, call, observe } = await setup(both, key);
      const facts: PrFacts = {
        ...prFact(12),
        ticketKeys: [],
        foundBy: 'review',
        reviewRequests: [{ kind: 'user', id: 'operator', asCodeOwner: false }],
      };
      await observe('github:board:o/r', { kind: 'pr', facts });
      const rows = () =>
        Promise.all(
          (['task', 'link', 'event', 'command'] as const).map((table) =>
            store.db.selectFrom(table).selectAll().execute(),
          ),
        );
      const before = await rows();
      const input = { mode: 'pr', pr: prUrl(12), reason: 'Take it.' };
      await expect(call('link.add', { ...input, task: key })).rejects.toMatchObject({
        code: 'link_conflict',
        hint: 'o/r#12 is tracked as a review request by task o/r#12. The link works after that task ends, or after the operator archives it: board task archive o/r#12.',
      });
      await expect(call('link.remove', { ...input, task: 'o/r#12' })).rejects.toMatchObject({
        code: 'link_conflict',
        hint: 'o/r#12 is a reviews task and lives by this pull request, so the link stays. To take the task off the board, archive it: board task archive o/r#12.',
      });
      expect(await rows()).toEqual(before);
    },
  );
});

describe('link rule hints in status', () => {
  const noKey = 'no key in branch or title by the link rules';
  const keyless = (number: number, state: PrFacts['state'] = 'open'): PrFacts => ({
    ...prFact(number, state),
    title: 'Unrelated work',
    headBranch: 'feature-work',
    ticketKeys: [],
  });
  const status = (store: Store, detail = false) =>
    getStatus({ store, config, clock, completeSince: new Map() }, { detail });

  it('gives an unlinked open tracker-repo PR without a key the link-rules reason', async () => {
    const { store, observe } = await setup();
    await observe('github:board:o/r', { kind: 'pr', facts: keyless(7) });
    const compact = await status(store);
    expect(compact.unlinkedPrs).toEqual([
      {
        repo: 'o/r',
        number: 7,
        url: prUrl(7),
        title: 'Unrelated work',
        state: 'open',
        draft: false,
        reason: noKey,
      },
    ]);
    const detailed = await status(store, true);
    expect(detailed.unlinkedPrs).toEqual([{ ...keyless(7), reason: noKey }]);
  });

  it('names the key of an unlinked PR whose task is not on the board', async () => {
    const { store, observe } = await setup();
    await observe('github:board:o/r', {
      kind: 'pr',
      facts: { ...keyless(7), ticketKeys: ['o/r#42'] },
    });
    const result = await status(store);
    expect(result.unlinkedPrs).toHaveLength(1);
    expect(result.unlinkedPrs[0]?.reason).toBe('no task on the board for o/r#42');
  });

  it('gives no reason for a merged PR or a sibling-repo PR', async () => {
    const sibling = configSchema.parse({
      ...structuredClone(defaultConfig),
      projects: [{ ...structuredClone(defaultConfig.projects[0]), repos: ['o/r', 'o/sib'] }],
    });
    const { store, observe } = await setup(sibling);
    await observe('github:board:o/r', { kind: 'pr', facts: keyless(7, 'merged') });
    await observe('github:board:o/sib', {
      kind: 'pr',
      facts: { ...keyless(8), repo: 'o/sib', url: 'https://github.com/o/sib/pull/8' },
    });
    const result = await getStatus(
      { store, config: sibling, clock, completeSince: new Map() },
      { detail: true },
    );
    expect(result.unlinkedPrs.map((pr) => `${pr.repo}#${String(pr.number)}`).sort()).toEqual([
      'o/r#7',
      'o/sib#8',
    ]);
    for (const pr of result.unlinkedPrs) expect('reason' in pr).toBe(false);
  });

  it('gives no link-rules reason to an open keyless PR found for review', async () => {
    const { store, observe } = await setup();
    await observe('github:board:o/r', {
      kind: 'pr',
      facts: { ...keyless(7), foundBy: 'review' },
    });
    for (const detail of [false, true]) {
      const result = await status(store, detail);
      expect(result.unlinkedPrs.map((pr) => pr.number)).toEqual([7]);
      expect('reason' in (result.unlinkedPrs[0] ?? {})).toBe(false);
    }
  });

  it('gives no reason for an open keyless PR whose link the operator removed', async () => {
    const { store, call, observe } = await setup();
    await observe('github:board:o/r', { kind: 'pr', facts: keyless(7) });
    await call('link.remove', { mode: 'pr', task, pr: prUrl(7), reason: 'Not this task.' });
    expect(
      await store.db.selectFrom('link').select(['entity', 'number', 'banned']).execute(),
    ).toEqual([{ entity: 'pr', number: 7, banned: 1 }]);
    for (const detail of [false, true]) {
      const result = await status(store, detail);
      expect(result.unlinkedPrs).toHaveLength(1);
      expect(result.unlinkedPrs[0]?.number).toBe(7);
      expect('reason' in (result.unlinkedPrs[0] ?? {})).toBe(false);
    }
  });

  it('hints a task whose session reports an observed PR the link rules did not link', async () => {
    const { store, observe } = await setup();
    await observe('github:board:o/r', { kind: 'pr', facts: keyless(7) });
    await observe('spur', {
      kind: 'session',
      facts: { ...sessionFact('worker-1'), pr: { repo: 'o/r', number: 7 } },
    });
    const hint =
      'Session worker-1 has PR o/r#7, but the link rules give it no link to this task; check projects[].link in config.yaml.';
    for (const detail of [false, true]) {
      const result = await status(store, detail);
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0]?.sessionCount).toBe(1);
      expect(result.tasks[0]?.linkHints).toEqual([hint]);
    }
  });

  it('gives no link hint when the session PR is linked or its link was removed by the operator', async () => {
    const linked = await setup();
    await linked.observe('github:board:o/r', { kind: 'pr', facts: prFact(7) });
    await linked.observe('spur', {
      kind: 'session',
      facts: { ...sessionFact('worker-1'), pr: { repo: 'o/r', number: 7 } },
    });
    const linkedRow = (await status(linked.store)).tasks[0];
    expect(linkedRow?.prCount).toBe(1);
    expect('linkHints' in (linkedRow ?? {})).toBe(false);

    const removed = await setup();
    await removed.observe('github:board:o/r', { kind: 'pr', facts: keyless(7) });
    await removed.call('link.remove', { mode: 'pr', task, pr: prUrl(7), reason: 'Wrong PR.' });
    await removed.observe('spur', {
      kind: 'session',
      facts: { ...sessionFact('worker-1'), pr: { repo: 'o/r', number: 7 } },
    });
    for (const detail of [false, true]) {
      const row = (await status(removed.store, detail)).tasks[0];
      expect(row?.sessionCount).toBe(1);
      expect('linkHints' in (row ?? {})).toBe(false);
    }
  });
});

describe('manual PR refresh preparation', () => {
  const input = { mode: 'pr', task, pr: prUrl(7), reason: 'Attach work.' };
  it('refreshes even an existing manual target, but never a stored-key replay', async () => {
    const { store, core } = await setup();
    let calls = 0;
    const registry = createOperationRegistry({
      config,
      clock,
      completeSince: new Map(),
      prPoller: () => async (source, ref) => {
        calls++;
        const facts = { ...prFact(ref.number, 'merged'), ticketKeys: [] };
        // A real runner commits this observation; it also proves no link transaction is held.
        await core.observe(source, {
          batch: {
            source,
            observedAt: at,
            complete: false,
            items: [{ kind: 'pr', facts }],
            entities: [{ ref, status: 'ok' }],
          },
          effectiveComplete: false,
          state: { gone: [] },
          outcomes: [],
        });
        return { ok: true, value: { status: 'ok', facts, observedAt: at } };
      },
    });
    const call = (key: string) =>
      dispatchOperation({ store, config, clock, registry }, 'link.add', input, 'operator', key);
    await call('first');
    await call('first');
    expect(calls).toBe(1);
    await call('second');
    expect(calls).toBe(2);
    expect(
      await store.db.selectFrom('link').selectAll().where('entity', '=', 'pr').execute(),
    ).toHaveLength(1);
    expect(
      (await store.db.selectFrom('pr_snapshot').select('state').executeTakeFirstOrThrow()).state,
    ).toBe('merged');
  });
  it('refuses missing, denied and archived targets before calling GitHub and applies no failed link', async () => {
    const { store } = await setup();
    let calls = 0;
    const registry = createOperationRegistry({
      config,
      clock,
      completeSince: new Map(),
      prPoller: () => () => {
        calls++;
        return Promise.resolve({ ok: false, error: { kind: 'timeout', message: 'Timeout' } });
      },
    });
    const call = (value: unknown, actor: ActorId = 'operator') =>
      dispatchOperation({ store, config, clock, registry }, 'link.add', value, actor, 'attempt');
    await expect(call(input, 'agent:worker/worker-1')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(call({ ...input, task: 'o/r#999' })).rejects.toMatchObject({ code: 'not_found' });
    expect(calls).toBe(0);
    await expect(call(input)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(calls).toBe(1);
    expect(
      await store.db.selectFrom('link').selectAll().where('entity', '=', 'pr').execute(),
    ).toEqual([]);
    await store.db
      .updateTable('task')
      .set({ membership: 'archived' })
      .where('key', '=', task)
      .execute();
    await expect(call(input)).rejects.toMatchObject({ code: 'task_archived' });
    expect(calls).toBe(1);
  });
});
