import { configSchema, type ActorId, type TicketFacts } from '@spur-board/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createApply,
  createMembershipMutations,
  createObservationCore,
  tickBoard,
  type Store,
} from '../../src/index.ts';
import { openTempStore } from '../support/store.ts';

const base = Date.parse('2026-11-04T12:00:00.000Z');
let now = base;
const clock = { now: () => now };
const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});
const source = 'github-issues:board:o/r';
const github = 'github:board:o/r';
const stores: Store[] = [];
function setup(boardConfig = config, warn?: Parameters<typeof createObservationCore>[0]['warn']) {
  const store = openTempStore('board-membership-').store;
  stores.push(store);
  return {
    store,
    core: createObservationCore({
      store,
      config: boardConfig,
      clock,
      ...(warn === undefined ? {} : { warn }),
    }),
  };
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  now = base;
});
interface Ticket {
  source: string;
  key: string;
}
function fact(
  inFilter: boolean,
  status = 'open',
  ticket: Ticket = { source, key: 'o/r#9' },
): TicketFacts {
  const [repo = '', number = ''] = ticket.key.split('#');
  return {
    trackerId: ticket.source,
    id: `node-${number}`,
    key: ticket.key,
    title: 'Ticket',
    status,
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter,
    url: `https://github.com/${repo}/issues/${number}`,
    updatedAt: new Date(now).toISOString(),
  };
}
async function ticketPoll(
  core: ReturnType<typeof createObservationCore>,
  inFilter: boolean,
  status = 'open',
  ticket: Ticket = { source, key: 'o/r#9' },
) {
  const at = new Date(now).toISOString();
  const item = fact(inFilter, status, ticket);
  await core.observe(ticket.source, {
    batch: {
      source: ticket.source,
      observedAt: at,
      complete: true,
      items: [{ kind: 'ticket', facts: item }],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
}
async function emptyPoll(core: ReturnType<typeof createObservationCore>, id: string) {
  const at = new Date(now).toISOString();
  await core.observe(id, {
    batch: { source: id, observedAt: at, complete: true, items: [], entities: [] },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
}

async function prPoll(
  core: ReturnType<typeof createObservationCore>,
  number: number,
  state: 'open' | 'merged' | 'closed',
) {
  const at = new Date(now).toISOString();
  await core.observe(github, {
    batch: {
      source: github,
      observedAt: at,
      complete: true,
      items: [
        {
          kind: 'pr',
          facts: {
            repo: 'o/r',
            number,
            url: `https://github.com/o/r/pull/${String(number)}`,
            title: `o/r#9 work ${String(number)}`,
            author: 'worker',
            headSha: 'a'.repeat(40),
            headBranch: `o/r#9-work-${String(number)}`,
            state,
            draft: false,
            mergeable: 'unknown',
            mergeState: 'unknown',
            requiredChecks: [],
            checks: [],
            reviews: [],
            reviewThreads: [],
            reviewRequests: [],
            ticketKeys: ['o/r#9'],
            updatedAt: at,
          },
        },
      ],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
}
async function terminalAt(store: Store) {
  return (await store.db.selectFrom('task').select('terminal_at').executeTakeFirstOrThrow())
    .terminal_at;
}
async function prState(store: Store, number: number) {
  return (
    await store.db
      .selectFrom('link')
      .select('pr_state')
      .where('entity', '=', 'pr')
      .where('number', '=', number)
      .executeTakeFirstOrThrow()
  ).pr_state;
}
/** Live tasks' column positions by key. */
async function positions(store: Store) {
  const rows = await store.db
    .selectFrom('task')
    .select(['key', 'position'])
    .where('membership', '!=', 'archived')
    .execute();
  return Object.fromEntries(rows.map((row) => [row.key, row.position]));
}
async function membership(store: Store) {
  return await store.db
    .selectFrom('task')
    .select(['membership', 'archive_reason'])
    .executeTakeFirstOrThrow();
}

it('archives filter loss only after a later complete poll from every required source', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 1_000;
  await emptyPoll(core, source);
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
  now += 1_000;
  await emptyPoll(core, 'spur');
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
  now += 1_000;
  await emptyPoll(core, github);
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
  now += 1_000;
  await emptyPoll(core, source);
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('archived');
});

it('warns once about a ticket detail of another shape and keeps the loose filter read', async () => {
  const warn = vi.fn();
  const { store, core } = setup(config, warn);
  await ticketPoll(core, true);
  await store.db.updateTable('ticket_snapshot').set({ detail: '{"inFilter":true}' }).execute();
  for (const id of ['spur', github]) {
    now += 1_000;
    await emptyPoll(core, id);
  }
  expect((await membership(store)).membership).toBe('active');
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ table: 'ticket_snapshot', column: 'detail', row: '1' }),
    expect.any(String),
  );
});

it('reactivates an out-of-filter archive when its ticket returns to the filter', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  // A live hand-added task, raw and without an event: filter rules skip it.
  await store.db
    .insertInto('task')
    .values({
      project: 'board',
      tracker_kind: 'github-issues',
      tracker_id: null,
      key: 'o/r#11',
      membership: 'active',
      archive_reason: null,
      column: 'todo',
      shadow_column: null,
      created_at: new Date(now).toISOString(),
      manual_include: 1,
      last_change_at: null,
      terminal_at: null,
      archive_slot_at: null,
    })
    .execute();
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
  now += 1_000;
  await emptyPoll(core, source);
  now += 1_000;
  await emptyPoll(core, 'spur');
  now += 1_000;
  await emptyPoll(core, github);
  now += 1_000;
  await emptyPoll(core, source);
  expect(
    (
      await store.db
        .selectFrom('task')
        .select('archive_reason')
        .where('key', '=', 'o/r#9')
        .executeTakeFirst()
    )?.archive_reason,
  ).toBe('out_of_filter');
  expect(await positions(store)).toEqual({ 'o/r#11': 1 });
  now += 1_000;
  await ticketPoll(core, true);
  expect(
    await store.db
      .selectFrom('task')
      .select(['membership', 'archive_reason'])
      .where('key', '=', 'o/r#9')
      .executeTakeFirst(),
  ).toMatchObject({
    membership: 'active',
    archive_reason: null,
  });
  expect(await positions(store)).toEqual({ 'o/r#9': 2, 'o/r#11': 1 });
  expect(
    await store.db.selectFrom('event').select('kind').where('kind', '=', 'task_added').execute(),
  ).toHaveLength(2);
});

it('archives terminal tasks on the next UTC Saturday and does not revive them', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await ticketPoll(core, true, 'closed');
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).toBeNull();
  now += 1_000;
  await emptyPoll(core, github);
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).toBe(new Date(base).toISOString());
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    await store.db.selectFrom('task').select(['membership', 'archive_reason']).executeTakeFirst(),
  ).toMatchObject({ membership: 'archived', archive_reason: 'done' });
  now += 60_000;
  await ticketPoll(core, true, 'open');
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('archived');
});

it('catches a Saturday archive slot after downtime', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await ticketPoll(core, true, 'closed');
  now += 1_000;
  await emptyPoll(core, github);
  now = Date.parse('2026-11-09T09:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  const task = await store.db
    .selectFrom('task')
    .select(['membership', 'archive_slot_at'])
    .executeTakeFirst();
  expect(task).toMatchObject({
    membership: 'archived',
    archive_slot_at: '2026-11-07T00:00:00.000Z',
  });
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    await store.db.selectFrom('event').select('id').where('kind', '=', 'task_archived').execute(),
  ).toHaveLength(1);
});

it('uses the configured weekday at the configured timezone boundary', async () => {
  const boardConfig = configSchema.parse({
    projects: config.projects,
    operator: { slack: 'operator' },
    archive: { doneWeekday: 'friday' },
    digest: { tz: 'America/Los_Angeles' },
  });
  const { store, core } = setup(boardConfig);
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await ticketPoll(core, true, 'closed');
  now += 1_000;
  await emptyPoll(core, github);
  now = Date.parse('2026-11-06T07:59:59.000Z');
  await tickBoard({ store, config: boardConfig, clock, completeSince: core.completeSince });
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
  now = Date.parse('2026-11-06T08:00:00.000Z');
  await tickBoard({ store, config: boardConfig, clock, completeSince: core.completeSince });
  expect(
    await store.db.selectFrom('task').select(['membership', 'archive_slot_at']).executeTakeFirst(),
  ).toMatchObject({
    membership: 'archived',
    archive_slot_at: '2026-11-06T08:00:00.000Z',
  });
});

it('archives on Sunday catch-up after a post-change GitHub poll', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await ticketPoll(core, true, 'closed');
  now = Date.parse('2026-11-08T09:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).toBeNull();
  await emptyPoll(core, github);
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    await store.db.selectFrom('task').select(['membership', 'archive_slot_at']).executeTakeFirst(),
  ).toMatchObject({
    membership: 'archived',
    archive_slot_at: '2026-11-07T00:00:00.000Z',
  });
});

it('does not mark a done ticket terminal while its linked PR is open', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await ticketPoll(core, true, 'closed');
  const at = new Date(now).toISOString();
  await core.observe(github, {
    batch: {
      source: github,
      observedAt: at,
      complete: true,
      items: [
        {
          kind: 'pr',
          facts: {
            repo: 'o/r',
            number: 7,
            url: 'https://github.com/o/r/pull/7',
            title: 'o/r#9 work',
            author: 'worker',
            headSha: 'a'.repeat(40),
            headBranch: 'o/r#9-work',
            state: 'open',
            draft: false,
            mergeable: 'unknown',
            mergeState: 'unknown',
            requiredChecks: [],
            checks: [],
            reviews: [],
            reviewThreads: [],
            reviewRequests: [],
            ticketKeys: ['o/r#9'],
            updatedAt: at,
          },
        },
      ],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).toBeNull();
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
});

it('manual archive excludes filter discovery until task.add clears it', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  const apply = createApply({ store, config, clock });
  const mutations = createMembershipMutations(config);
  await apply(mutations.archive, { task: 'o/r#9' }, 'operator');
  now += 1_000;
  await ticketPoll(core, true);
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('archived');
  await apply(mutations.add, { task: 'o/r#9' }, 'operator');
  expect(
    await store.db.selectFrom('task').select(['membership', 'manual_exclude']).executeTakeFirst(),
  ).toMatchObject({ membership: 'active', manual_exclude: 0 });
  // A later task sits after o/r#9, so a same-value membership write would swap them.
  await apply(mutations.add, { task: 'o/r#11' }, 'operator');
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
  await apply(mutations.add, { task: 'o/r#9' }, 'operator');
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
  await apply(mutations.archive, { task: 'o/r#9' }, 'operator');
  expect(await positions(store)).toEqual({ 'o/r#11': 1 });
  await apply(mutations.add, { task: 'o/r#9' }, 'operator');
  expect(await positions(store)).toEqual({ 'o/r#9': 2, 'o/r#11': 1 });
});

function trackerConfig(jiraId: string, projectKeys: string[]) {
  return configSchema.parse({
    projects: [
      {
        id: 'board',
        tracker: { type: 'github-issues', repo: 'my-org/board', label: 'board' },
        repos: ['my-org/board'],
        operatorGithubLogin: 'operator',
      },
      {
        id: jiraId,
        tracker: {
          type: 'jira',
          baseUrl: 'https://jira.example.test',
          jql: 'project = MY',
          doneStatuses: ['Done'],
          readyStatuses: ['Ready'],
          projectKeys,
        },
        repos: ['my-org/web'],
        operatorGithubLogin: 'operator',
      },
    ],
    operator: { slack: 'operator' },
    digest: { tz: 'UTC' },
  });
}

async function addedProject(boardConfig: ReturnType<typeof trackerConfig>, key: string) {
  const { store } = setup(boardConfig);
  const apply = createApply({ store, config: boardConfig, clock });
  const mutations = createMembershipMutations(boardConfig);
  await apply(mutations.add, { task: key }, 'operator');
  return store.db.selectFrom('task').select(['project', 'key']).executeTakeFirst();
}

it('resolves a task key by its form, never a # key to Jira', async () => {
  const boardConfig = trackerConfig('jira', ['MY']);
  expect(await addedProject(boardConfig, 'my-org/board#1')).toEqual({
    project: 'board',
    key: 'my-org/board#1',
  });
  expect((await addedProject(boardConfig, 'MY-12'))?.project).toBe('jira');
  expect((await addedProject(boardConfig, 'my-12'))?.project).toBe('jira');
  for (const key of ['MY-12#3', 'my-org#1']) {
    const { store } = setup(boardConfig);
    const apply = createApply({ store, config: boardConfig, clock });
    await expect(
      apply(createMembershipMutations(boardConfig).add, { task: key }, 'operator'),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await store.db.selectFrom('task').select('id').executeTakeFirst()).toBeUndefined();
  }
});

const repoConfig = (repo: string) =>
  configSchema.parse({
    projects: [
      {
        id: 'board',
        tracker: { type: 'github-issues', repo, label: 'board' },
        repos: [repo],
        operatorGithubLogin: 'operator',
      },
    ],
    operator: { slack: 'operator' },
    digest: { tz: 'UTC' },
  });
type Seed = 'poll' | 'pre-fix O/R#9' | 'done' | null;
it.each<{
  name: string;
  boardConfig: typeof config;
  seed: Seed;
  adds: string[];
  keys: string[];
  otherSpelling: (true | undefined)[] | 'task_archived';
  poll?: Ticket;
}>([
  {
    name: 'O/R#9 returns the polled o/r#9',
    boardConfig: config,
    seed: 'poll',
    adds: ['O/R#9'],
    keys: ['o/r#9'],
    otherSpelling: [true],
  },
  {
    name: 'o/R#9 returns the polled o/r#9',
    boardConfig: config,
    seed: 'poll',
    adds: ['o/R#9'],
    keys: ['o/r#9'],
    otherSpelling: [true],
  },
  {
    name: 'o/r#9 returns the polled o/r#9 as stored',
    boardConfig: config,
    seed: 'poll',
    adds: ['o/r#9'],
    keys: ['o/r#9'],
    otherSpelling: [undefined],
  },
  {
    name: 'a new O/R#9 is stored as tracker.repo spells it',
    boardConfig: config,
    seed: null,
    adds: ['O/R#9'],
    keys: ['o/r#9'],
    otherSpelling: [undefined],
  },
  {
    name: 'a new acme/web#9 is stored as Acme/Web#9 and the poll takes it over',
    boardConfig: repoConfig('Acme/Web'),
    seed: null,
    adds: ['acme/web#9'],
    keys: ['Acme/Web#9'],
    otherSpelling: [undefined],
    poll: { source: 'github-issues:board:acme/web', key: 'Acme/Web#9' },
  },
  {
    name: 'a second O/R#9 under a new idempotency key still returns o/r#9',
    boardConfig: config,
    seed: 'poll',
    adds: ['O/R#9', 'O/R#9'],
    keys: ['o/r#9'],
    otherSpelling: [true, true],
  },
  {
    name: 'o/r#9 returns a pre-fix O/R#9',
    boardConfig: config,
    seed: 'pre-fix O/R#9',
    adds: ['o/r#9'],
    keys: ['O/R#9'],
    otherSpelling: [true],
  },
  {
    name: 'O/R#9 returns a pre-fix O/R#9 as stored',
    boardConfig: config,
    seed: 'pre-fix O/R#9',
    adds: ['O/R#9'],
    keys: ['O/R#9'],
    otherSpelling: [undefined],
  },
  {
    name: 'a Jira key keeps its exact match',
    boardConfig: trackerConfig('jira', ['MY']),
    seed: null,
    adds: ['MY-12', 'my-12'],
    keys: ['MY-12', 'my-12'],
    otherSpelling: [undefined, undefined],
  },
  {
    name: 'a short R#9 returns the polled o/r#9',
    boardConfig: config,
    seed: 'poll',
    adds: ['R#9'],
    keys: ['o/r#9'],
    otherSpelling: [undefined],
  },
  {
    name: 'a short R#9 returns a pre-fix O/R#9',
    boardConfig: config,
    seed: 'pre-fix O/R#9',
    adds: ['R#9'],
    keys: ['O/R#9'],
    otherSpelling: [undefined],
  },
  {
    name: 'O/R#9 keeps the Done archive of o/r#9 final',
    boardConfig: config,
    seed: 'done',
    adds: ['O/R#9'],
    keys: ['o/r#9'],
    otherSpelling: 'task_archived',
  },
])('adds a GitHub key in any letter case once: $name', async (row) => {
  const { store, core } = setup(row.boardConfig);
  const apply = createApply({ store, config: row.boardConfig, clock });
  if (row.seed === 'poll' || row.seed === 'done') await ticketPoll(core, true);
  if (row.seed === 'done')
    await store.db
      .updateTable('task')
      .set({ membership: 'archived', archive_reason: 'done' })
      .execute();
  if (row.seed === 'pre-fix O/R#9') {
    const upper = repoConfig('O/R');
    await createApply({ store, config: upper, clock })(
      createMembershipMutations(upper).add,
      { task: 'O/R#9' },
      'operator',
    );
  }
  const add = createMembershipMutations(row.boardConfig).add;
  if (row.otherSpelling === 'task_archived') {
    await expect(apply(add, { task: row.adds[0] ?? '' }, 'operator', 'k0')).rejects.toMatchObject({
      code: 'task_archived',
    });
  } else {
    const fields = [];
    for (const [index, task] of row.adds.entries()) {
      const result = await apply(add, { task }, 'operator', `k${String(index)}`);
      expect(result.task.key).toBe(row.keys[Math.min(index, row.keys.length - 1)]);
      fields.push(result.otherSpelling);
    }
    expect(fields).toEqual(row.otherSpelling);
  }
  if (row.poll !== undefined) await ticketPoll(core, true, 'open', row.poll);
  const rows = await store.db
    .selectFrom('task')
    .select(['key', 'tracker_id'])
    .orderBy('id')
    .execute();
  expect(rows.map((task) => task.key)).toEqual(row.keys);
  if (row.poll !== undefined) expect(rows[0]?.tracker_id).not.toBeNull();
});

it('keeps a # key away from a Jira project with no project keys', async () => {
  expect((await addedProject(trackerConfig('any', []), 'my-org/board#1'))?.project).toBe('board');
});

it.each([
  ['agent:alpha-ops/ops-1', 'alpha'],
  ['agent:beta-ops/ops-1', null],
  ['operator', 'alpha'],
] as const)(
  'lets %s add a new key of a project without a board-wide operator: %s',
  async (actor: ActorId, added) => {
    const split = configSchema.parse({
      projects: ['alpha', 'beta'].map((id) => ({
        id,
        tracker: { type: 'github-issues', repo: `${id}/r`, label: 'board' },
        repos: [`${id}/r`],
        operatorGithubLogin: 'operator',
        spurProjects: [{ name: `${id}-ops`, role: 'operator' }],
      })),
      operator: { slack: 'operator' },
      digest: { tz: 'UTC' },
    });
    const { store } = setup(split);
    const apply = createApply({ store, config: split, clock });
    const run = apply(createMembershipMutations(split).add, { task: 'alpha/r#5' }, actor, 'add');
    if (added === null) await expect(run).rejects.toMatchObject({ code: 'forbidden' });
    else await run;
    const task = await store.db.selectFrom('task').select('project').executeTakeFirst();
    expect(task?.project ?? null).toBe(added);
  },
);

it('does not use a poll started before the task changed to prove absence', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 2_000;
  const changed = new Date(now).toISOString();
  await store.transaction(async (trx) => {
    await trx
      .updateTable('task')
      .set({ last_change_at: changed })
      .where('key', '=', 'o/r#9')
      .execute();
  });
  await core.observe(source, {
    batch: {
      source,
      observedAt: new Date(base + 1_000).toISOString(),
      complete: true,
      items: [],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: new Date(base + 1_000).toISOString(), gone: [] },
    outcomes: [],
  });
  now += 1_000;
  await emptyPoll(core, github);
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
});

it('does not infer filter loss from a partial tracker listing', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 1_000;
  await core.observe(source, {
    batch: {
      source,
      observedAt: new Date(now).toISOString(),
      complete: false,
      items: [],
      entities: [],
    },
    effectiveComplete: false,
    state: { lastCompleteAt: new Date(base).toISOString(), gone: [] },
    outcomes: [],
  });
  now += 1_000;
  await emptyPoll(core, github);
  const task = await store.db.selectFrom('task').select('membership').executeTakeFirst();
  expect(task?.membership).toBe('active');
});

it('retains filter loss with an open linked PR and raises an item', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  const task = await store.db.selectFrom('task').select('id').executeTakeFirstOrThrow();
  // A hand-added task after o/r#9: the out_of_filter raise and clear must not move o/r#9 last.
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#11' },
    'operator',
  );
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
  await store.transaction(async (trx) => {
    await trx
      .insertInto('pr_snapshot')
      .values({
        repo: 'o/r',
        number: 7,
        head_sha: 'a'.repeat(40),
        head_branch: 'work',
        state: 'open',
        draft: 0,
        mergeable: null,
        merge_state: null,
        detail: '{}',
        source: github,
        observed_at: new Date(now).toISOString(),
      })
      .execute();
    await trx
      .insertInto('link')
      .values({
        task_id: task.id,
        entity: 'pr',
        repo: 'o/r',
        number: 7,
        pr_state: 'active',
        pr_open: 1,
        session_id: null,
        role: null,
        source: 'manual',
        banned: 0,
        created_at: new Date(now).toISOString(),
      })
      .execute();
  });
  now += 1_000;
  await emptyPoll(core, source);
  now += 1_000;
  await emptyPoll(core, github);
  now += 1_000;
  await emptyPoll(core, source);
  expect(
    (
      await store.db
        .selectFrom('task')
        .select('membership')
        .where('key', '=', 'o/r#9')
        .executeTakeFirst()
    )?.membership,
  ).toBe('out_of_filter');
  expect(
    (
      await store.db
        .selectFrom('operator_item')
        .select('text')
        .where('cleared_at', 'is', null)
        .execute()
    ).some((item) => item.text.includes('left the tracker filter')),
  ).toBe(true);
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
  now += 1_000;
  await ticketPoll(core, true);
  expect(
    (
      await store.db
        .selectFrom('task')
        .select('membership')
        .where('key', '=', 'o/r#9')
        .executeTakeFirst()
    )?.membership,
  ).toBe('active');
  expect(await positions(store)).toEqual({ 'o/r#9': 1, 'o/r#11': 2 });
});

it('retains filter loss with a live linked session, flag, and item', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  const at = new Date(now).toISOString();
  await core.observe('spur', {
    batch: {
      source: 'spur',
      observedAt: at,
      complete: true,
      items: [
        {
          kind: 'session',
          facts: {
            id: 'worker-1',
            spurProject: 'worker',
            branch: 'o/r#9-work',
            pr: null,
            links: { 'board-worker': 'https://github.com/o/r/issues/9' },
            lifecycle: 'running',
            health: 'working',
            healthSince: at,
            lastActivityAt: null,
            endedAt: null,
            endReason: null,
          },
        },
      ],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
  now += 1_000;
  await emptyPoll(core, source);
  const task = await store.db
    .selectFrom('task')
    .select(['id', 'membership'])
    .executeTakeFirstOrThrow();
  expect(task.membership).toBe('out_of_filter');
  expect(
    await store.db
      .selectFrom('event')
      .select('kind')
      .where('task_id', '=', task.id)
      .where('kind', '=', 'flag_raised')
      .execute(),
  ).toHaveLength(1);
  expect(
    await store.db
      .selectFrom('operator_item')
      .select('item_key')
      .where('task_id', '=', task.id)
      .where('cleared_at', 'is', null)
      .execute(),
  ).toEqual([{ item_key: `filter:${String(task.id)}` }]);
});

async function listingPoll(core: ReturnType<typeof createObservationCore>, facts: TicketFacts[]) {
  const at = new Date(now).toISOString();
  await core.observe(source, {
    batch: {
      source,
      observedAt: at,
      complete: true,
      items: facts.map((facts) => ({ kind: 'ticket' as const, facts })),
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
}
function other(status = 'open'): TicketFacts {
  return { ...fact(true, status), id: 'node-10', key: 'o/r#10' };
}
async function snapshot(store: Store) {
  const row = await store.db
    .selectFrom('ticket_snapshot')
    .innerJoin('task', 'task.id', 'ticket_snapshot.task_id')
    .select(['ticket_snapshot.detail', 'task.membership', 'task.last_change_at'])
    .where('task.key', '=', 'o/r#9')
    .executeTakeFirstOrThrow();
  return { ...row, fact: JSON.parse(row.detail) as TicketFacts };
}

it('admits only the open issues of a first observe', async () => {
  const { store, core } = setup();
  await listingPoll(core, [fact(true), other('closed')]);
  expect((await store.db.selectFrom('task').select('key').execute()).map((t) => t.key)).toEqual([
    'o/r#9',
  ]);
  expect(
    await store.db.selectFrom('event').select('kind').where('kind', '=', 'task_added').execute(),
  ).toHaveLength(1);
});

it('archives a task closed on the board at the next slot, not as out of filter', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 1_000;
  await ticketPoll(core, true, 'closed');
  now += 1_000;
  await emptyPoll(core, github);
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).not.toBeNull();
  now += 1_000;
  await emptyPoll(core, source);
  now += 1_000;
  await emptyPoll(core, 'spur');
  now += 1_000;
  await emptyPoll(core, github);
  now += 1_000;
  await emptyPoll(core, source);
  const after = await snapshot(store);
  expect(after.fact.inFilter).toBe(true);
  expect(after.membership).toBe('active');
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    await store.db.selectFrom('task').select(['membership', 'archive_reason']).executeTakeFirst(),
  ).toMatchObject({ membership: 'archived', archive_reason: 'done' });
});

it('requests open tracked GitHub issues and not closed ones', async () => {
  const { store, core } = setup();
  await listingPoll(core, [fact(true), other()]);
  now += 1_000;
  await listingPoll(core, [fact(true), other('closed')]);
  expect((await core.context(source)).observe.tickets).toEqual([
    { kind: 'ticket', trackerId: source, id: 'node-9', key: 'o/r#9' },
  ]);
  expect((await snapshot(store)).fact.inFilter).toBe(true);
});

it('leaves an archived GitHub task untouched when a complete batch omits it', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 1_000;
  await ticketPoll(core, true, 'closed');
  now += 1_000;
  await emptyPoll(core, github);
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect((await snapshot(store)).membership).toBe('archived');
  now += 60_000;
  await ticketPoll(core, true, 'open');
  const before = await snapshot(store);
  const changes = async () =>
    (
      await store.db
        .selectFrom('event')
        .select('id')
        .where('kind', '=', 'ticket_facts_changed')
        .execute()
    ).length;
  const changed = await changes();
  now += 1_000;
  await emptyPoll(core, source);
  const after = await snapshot(store);
  expect(after.fact.inFilter).toBe(true);
  expect(after.last_change_at).toBe(before.last_change_at);
  expect(after.membership).toBe('archived');
  expect(await changes()).toBe(changed);
});

it('clears terminal when a closed task reopens before its slot', async () => {
  const { store, core } = setup();
  await ticketPoll(core, true);
  now += 1_000;
  await ticketPoll(core, true, 'closed');
  now += 1_000;
  await emptyPoll(core, github);
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).not.toBeNull();
  now += 1_000;
  await ticketPoll(core, true);
  expect(
    (await store.db.selectFrom('task').select('terminal_at').executeTakeFirst())?.terminal_at,
  ).toBeNull();
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(
    (await store.db.selectFrom('task').select('membership').executeTakeFirst())?.membership,
  ).toBe('active');
});

it('keeps a task off Done while a second active PR is open after the first merged', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await prPoll(core, 7, 'open');
  now += 1_000;
  await prPoll(core, 7, 'merged');
  // The ticket is still open: the merge is not the end of the task.
  expect(await terminalAt(store)).toBeNull();
  now += 1_000;
  await prPoll(core, 8, 'open');
  expect(await prState(store, 8)).toBe('active');
  expect(await terminalAt(store)).toBeNull();
  now += 1_000;
  await emptyPoll(core, github);
  expect(await terminalAt(store)).toBeNull();
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect((await membership(store)).membership).toBe('active');
  now += 60_000;
  await prPoll(core, 8, 'merged');
  expect(await terminalAt(store)).toBeNull();
  now += 1_000;
  await ticketPoll(core, true, 'closed');
  expect(await terminalAt(store)).not.toBeNull();
  now += 1_000;
  await emptyPoll(core, github);
  now = Date.parse('2026-11-14T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(await membership(store)).toMatchObject({ membership: 'archived', archive_reason: 'done' });
});

it('keeps a task off Done while a conflict PR is open after the active PR merged', async () => {
  const { store, core } = setup();
  now = base - 1_000;
  await ticketPoll(core, true);
  now = base;
  await prPoll(core, 7, 'open');
  now += 1_000;
  await prPoll(core, 8, 'open');
  expect(await prState(store, 8)).toBe('conflict');
  now += 1_000;
  await prPoll(core, 7, 'merged');
  expect(await terminalAt(store)).toBeNull();
  now += 1_000;
  await emptyPoll(core, github);
  expect(await terminalAt(store)).toBeNull();
  now = Date.parse('2026-11-07T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect((await membership(store)).membership).toBe('active');
  now += 60_000;
  await prPoll(core, 8, 'closed');
  expect(await prState(store, 8)).toBe('conflict');
  expect(await terminalAt(store)).toBeNull();
  now += 1_000;
  await ticketPoll(core, true, 'closed');
  expect(await terminalAt(store)).not.toBeNull();
  now += 1_000;
  await emptyPoll(core, github);
  now = Date.parse('2026-11-14T00:00:00.000Z');
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(await membership(store)).toMatchObject({ membership: 'archived', archive_reason: 'done' });
});
