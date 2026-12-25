import {
  configSchema,
  type ActorId,
  type ColumnId,
  type Config,
  type OperationId,
} from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { projectForKey, reviewsProjectForKey, taskUrl } from '../../src/app/board-utils.ts';
import { commandReply } from '../../src/app/command-replies.ts';
import { storedKey } from '../../src/app/membership.ts';
import { dispatchOperation } from '../../src/app/operations.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { decideTokenInTransaction } from '../../src/app/tokens.ts';
import { CommandError, createOperationRegistry, type Store } from '../../src/index.ts';
import type { Row } from '../../src/store/schema.ts';
import { enrollIntegration, NOW } from '../support/integration.ts';
import { openTempStore } from '../support/store.ts';

// How a task key names a project: tracker forms through `projectForKey`, and the short key of a
// reviewed repo through `reviewsProjectForKey`, which only `storedKey` falls back to.

const jira = (id: string, repos: string[], reviews: boolean) => ({
  id,
  tracker: {
    type: 'jira',
    baseUrl: 'https://jira.example.test',
    jql: `project = ${id.toUpperCase()}`,
    doneStatuses: ['Done'],
    readyStatuses: ['Ready'],
    projectKeys: [id.toUpperCase()],
  },
  repos,
  operatorGithubLogin: 'operator',
  ...(reviews ? { flows: { reviews: { mode: 'shadow' } } } : {}),
});

const config = configSchema.parse({
  projects: [
    jira('web', ['O/X', 'o/shared'], true),
    jira('api', ['o/shared'], true),
    jira('ops', ['o/plain'], false),
    {
      id: 'gh',
      tracker: { type: 'github-issues', repo: 'p/y', label: 'board' },
      repos: ['p/y'],
      operatorGithubLogin: 'operator',
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});

/** `config` with the github-issues project tracking `p/x`, which takes the short key `x#12`. */
const tracked = configSchema.parse({
  ...config,
  projects: config.projects.map((project) =>
    project.id === 'gh'
      ? {
          ...project,
          tracker: { type: 'github-issues', repo: 'p/x', label: 'board' },
          repos: ['p/x'],
        }
      : project,
  ),
});

const task = (patch: Partial<Row<'task'>>) =>
  ({ project: 'web', key: 'O/X#12', ...patch }) as Row<'task'>;

describe('task keys', () => {
  it.each([
    ['o/x#12', 'web', 'O/X'],
    ['x#12', 'web', 'O/X'],
    ['O/X#12', 'web', 'O/X'],
    ['o/shared#12', null, null],
    ['shared#12', null, null],
    ['o/plain#12', null, null],
    ['WEB-12', null, null],
  ])('reviewsProjectForKey(%s) is project %s, repo %s', (key, project, repo) => {
    const found = reviewsProjectForKey(config, key);
    expect(found === null ? [null, null] : [found.project.id, found.repo]).toEqual([project, repo]);
  });

  it.each([
    ['o/x#12', null],
    ['x#12', null],
    ['WEB-12', 'web'],
    ['p/y#12', 'gh'],
  ])('projectForKey(%s) stays tracker-only: %s', (key, project) => {
    expect(projectForKey(config, key)?.id ?? null).toBe(project);
  });

  it.each([
    [config, 'x#12', 'O/X#12'],
    [config, 'o/x#12', 'o/x#12'],
    [config, 'y#12', 'p/y#12'],
    [config, 'WEB-12', 'WEB-12'],
    [tracked, 'x#12', 'p/x#12'],
  ])('storedKey of %#: %s is %s', (boardConfig, key, stored) => {
    expect(storedKey(boardConfig, key)).toBe(stored);
  });

  it('storedKey keeps the tracker error for a short key nothing takes', () => {
    expect(() => storedKey(config, 'shared#12')).toThrow('not_found');
  });

  it('storedKey keeps the tracker error for a short key two trackers take', () => {
    const issues = (id: string, repo: string) => ({
      id,
      tracker: { type: 'github-issues', repo, label: 'board' },
      repos: [repo],
      operatorGithubLogin: 'operator',
    });
    const ambiguous = configSchema.parse({
      ...config,
      projects: [issues('a', 'a/web'), issues('b', 'b/web'), jira('c', ['c/web'], true)],
    });
    expect(reviewsProjectForKey(ambiguous, 'web#12')?.repo).toBe('c/web');
    expect(() => storedKey(ambiguous, 'web#12')).toThrow('not_found');
  });

  it.each([
    [task({ tracker_kind: 'pr' }), 'https://github.com/O/X/pull/12'],
    [
      task({ tracker_kind: 'github-issues', project: 'gh', key: 'p/y#3' }),
      'https://github.com/p/y/issues/3',
    ],
    [task({ tracker_kind: 'jira', key: 'WEB-3' }), 'https://jira.example.test/browse/WEB-3'],
  ])('taskUrl of %#', (row, url) => {
    expect(taskUrl(row, config)).toBe(url);
  });
});

// Every operation that takes a task key, run through the dispatcher on a fresh store: a full
// GitHub key in another letter case acts on the stored task, as its stored spelling does.

const issues = (id: string, label = 'board') => ({
  id,
  tracker: { type: 'github-issues', repo: 'o/r', label },
  repos: ['o/r'],
  operatorGithubLogin: 'operator',
  spurProjects: [{ name: 'worker', role: 'worker' }],
});
const board = (projects: unknown[]) =>
  configSchema.parse({ projects, operator: { slack: 'operator' }, digest: { tz: 'UTC' } });
const single = board([issues('gh'), jira('web', ['o/web'], false)]);
const twins = board([issues('gh'), issues('gh2', 'mirror')]);
/** The `o/r` tracker also reviews its repo's pull requests. */
const reviewing = board([
  { ...issues('gh'), flows: { reviews: { mode: 'shadow' } } },
  jira('web', ['o/web'], false),
]);
/** The `o/r` tracker in one project, the reviews of `o/r` in another. */
const split = board([issues('gh'), jira('rv', ['o/r'], true)]);

/** A task row: its project, its stored key, and `reviews` for a reviews task of a pull request. */
type Seed = [project: string, key: string, reviews?: 'reviews'];

const clock = { now: () => Date.parse(NOW) };
const prUrl = (repo: string) => `https://github.com/${repo}/pull/5`;
const sha = 'a'.repeat(40);
/** A worker session of every seeded task: a project agent and the executor of its Todo column. */
const agent = 'agent:worker/worker-1';

/**
 * Tasks in Todo, each with a read ticket, so `board hold --watch comment` reads it in `prepare`,
 * a worker session and its own open pull request, so a shadow submit polls it in `prepare`.
 */
async function seed(store: Store, rows: Seed[]) {
  for (const [project, key, reviews] of rows) {
    const { id } = await store.db
      .insertInto('task')
      .values({
        project,
        tracker_kind: reviews === 'reviews' ? 'pr' : key.includes('#') ? 'github-issues' : 'jira',
        tracker_id: `ticket:${key}`,
        key,
        membership: 'active',
        archive_reason: null,
        ...(reviews === 'reviews' ? { flow: 'reviews' as const } : {}),
        // A reviews column under the stored dev `ColumnId` type, as the dispatcher writes it.
        column: reviews === 'reviews' ? ('agent-review' as ColumnId) : 'todo',
        shadow_column: null,
        created_at: NOW,
        manual_include: 1,
        last_change_at: NOW,
        terminal_at: null,
        archive_slot_at: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const link = {
      task_id: id,
      source: 'manual',
      banned: 0,
      created_at: NOW,
      ticket_key: null,
    } as const;
    await store.db
      .insertInto('link')
      .values([
        {
          ...link,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          session_id: 'worker-1',
          role: 'worker',
          pr_open: null,
        },
        {
          ...link,
          entity: 'pr',
          repo: 'o/r',
          number: 100 + id,
          pr_state: 'active',
          session_id: null,
          role: null,
          pr_open: 1,
        },
      ])
      .execute();
  }
}

function storeOf(boardConfig: Config) {
  const { store } = openTempStore('task-keys-');
  const registry = createOperationRegistry({
    config: boardConfig,
    clock,
    completeSince: new Map(),
    prPoller: () => (_source, ref) =>
      Promise.resolve({
        ok: true,
        value: {
          status: 'ok',
          facts: {
            repo: ref.repo,
            number: ref.number,
            url: prUrl(ref.repo),
            title: 'Work',
            author: 'worker',
            headSha: sha,
            headBranch: 'work',
            state: 'open',
            draft: false,
            mergeable: 'mergeable',
            mergeState: 'clean',
            requiredChecks: [],
            checks: [],
            reviews: [],
            reviewThreads: [],
            reviewRequests: [],
            ticketKeys: [],
            updatedAt: NOW,
          },
          observedAt: NOW,
        },
      }),
  });
  const deps = { store, config: boardConfig, clock, registry };
  /** The output, or the code and hint of the refusal. */
  const outcome = async (
    id: OperationId,
    input: unknown,
    actor: ActorId = 'operator',
    key = 'k1',
  ) => {
    try {
      return await dispatchOperation(deps, id, input, actor, key);
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return { code: error.code, hint: error.hint };
    }
  };
  return { store, outcome };
}

/**
 * Each operation with the key under test and another task of the same project, and the actor when
 * the operator's refusal would come before a lookup the row reaches.
 */
const OPS: [name: string, OperationId, (key: string, other: string) => unknown, ActorId?][] = [
  ['task.get', 'task.get', (task) => ({ task })],
  ['task.history', 'task.history', (task) => ({ task })],
  ['task.archive', 'task.archive', (task) => ({ task })],
  [
    'link.add',
    'link.add',
    (task, other) => ({
      mode: 'pr',
      task,
      pr: prUrl(other.includes('/') ? 'o/r' : 'o/web'),
      reason: 'r',
    }),
  ],
  [
    'link.add session',
    'link.add',
    (task) => ({ mode: 'session', task, session: 'worker-2', reason: 'r' }),
  ],
  [
    'link.remove',
    'link.remove',
    (task, other) => ({
      mode: 'pr',
      task,
      pr: prUrl(other.includes('/') ? 'o/r' : 'o/web'),
      reason: 'r',
    }),
  ],
  ['block.ask', 'block.ask', (task) => ({ task, text: 'Which one?' })],
  ['comment.add', 'comment.add', (task) => ({ task, text: 'A note' })],
  ['block.create', 'block.create', (task) => ({ task, type: 'external', reason: 'r' })],
  ['block.ask agent', 'block.ask', (task) => ({ task, text: 'Which one?' }), agent],
  ['block.hold', 'block.hold', (task) => ({ task, reason: 'r' })],
  ['block.hold watch', 'block.hold', (task) => ({ task, reason: 'r', watch: 'comment' })],
  ['task.submit', 'task.submit', (turn) => ({ turn, sha })],
  ['task.submit executor', 'task.submit', (turn) => ({ turn, sha }), agent],
  ['review.take', 'review.take', (task) => ({ task, reason: 'r' })],
  ['review.round', 'review.round', (task) => ({ task })],
  ['task.move', 'task.move', (task) => ({ mode: 'manual', task, column: 'triage', reason: 'r' })],
  ['task.order task', 'task.order', (task, other) => ({ mode: 'before', task, anchor: other })],
  ['task.order anchor', 'task.order', (anchor, other) => ({ mode: 'before', task: other, anchor })],
];
/** Operations that take only the full key, so a short key answers `not_found`. */
const FULL_ONLY = new Set([
  'task.archive',
  'block.ask',
  'block.ask agent',
  'block.create',
  'comment.add',
]);
const missCode = (name: string) =>
  name === 'task.order anchor' ? 'order_anchor_invalid' : 'not_found';

const SINGLE: Seed[] = [
  ['gh', 'o/r#9'],
  ['gh', 'o/r#10'],
  ['web', 'WEB-9'],
  ['web', 'WEB-10'],
];

async function run(
  boardConfig: Config,
  rows: Seed[],
  [, id, input, actor]: (typeof OPS)[number],
  key: string,
) {
  const { outcome, store } = storeOf(boardConfig);
  await seed(store, rows);
  try {
    return await outcome(id, input(key, /^[A-Za-z]+-/.test(key) ? 'WEB-10' : 'o/r#10'), actor);
  } finally {
    await store.close();
  }
}

/** The key a result names as the one acted on: the anchor of an order, else the task. */
function actedOn(name: string, result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return undefined;
  const { task, next } = result as { task?: unknown; next?: unknown };
  if (name === 'task.order anchor') return next;
  return typeof task === 'object' && task !== null && 'key' in task ? task.key : task;
}

const codeOf = (result: unknown) =>
  typeof result === 'object' && result !== null && 'code' in result ? result.code : 'ok';

describe('task key letter case', () => {
  const cases = OPS.flatMap((op) => ['O/R#9', 'o/R#9', 'O/r#9', 'r#9'].map((key) => ({ op, key })));
  it.each(cases)('$op.0 with $key acts as o/r#9 does', async ({ op, key }) => {
    const baseline = await run(single, SINGLE, op, 'o/r#9');
    expect(codeOf(baseline)).not.toBe(missCode(op[0]));
    const result = await run(single, SINGLE, op, key);
    if (key === 'r#9' && FULL_ONLY.has(op[0])) expect(codeOf(result)).toBe('not_found');
    else {
      expect(result).toEqual(baseline);
      // The stored spelling contains the short key, never another case of the full key.
      if (key !== 'r#9') expect(JSON.stringify(result)).not.toContain(key);
    }
  });

  it.each(OPS)('%s finds a Jira key as stored only', async (...op) => {
    const found = await run(single, SINGLE, op, 'WEB-9');
    expect(codeOf(found)).not.toBe(missCode(op[0]));
    expect(codeOf(await run(single, SINGLE, op, 'web-9'))).toBe(missCode(op[0]));
  });

  it.each(OPS)('%s answers a key no task has as before', async (...op) => {
    for (const key of ['o/r#99', 'x/r#9'])
      expect(codeOf(await run(single, SINGLE, op, key))).toBe(missCode(op[0]));
  });

  it.each(OPS)('%s keeps two stored spellings apart', async (...op) => {
    const rows: Seed[] = [
      ['gh', 'o/r#9'],
      ['gh', 'O/R#9'],
      ['gh', 'o/r#10'],
    ];
    for (const [key, other] of [
      ['o/r#9', 'O/R#9'],
      ['O/R#9', 'o/r#9'],
    ] as const) {
      const result = await run(single, rows, op, key);
      expect(codeOf(result)).not.toBe(missCode(op[0]));
      expect(actedOn(op[0], result) ?? key).toBe(key);
      // An order result also names the column's other tasks.
      if (!op[0].startsWith('task.order')) expect(JSON.stringify(result)).not.toContain(other);
    }
    expect(codeOf(await run(single, rows, op, 'o/R#9'))).toBe(missCode(op[0]));
  });

  it.each(OPS)('%s reads a key two projects store as its stored spelling', async (...op) => {
    const rows: Seed[] = [
      ['gh', 'o/r#9'],
      ['gh2', 'o/r#9'],
      ['gh', 'o/r#10'],
    ];
    const baseline = await run(twins, rows, op, 'o/r#9');
    // A full key two trackers take names no project to link in.
    if (op[1] !== 'link.add') expect(codeOf(baseline)).not.toBe(missCode(op[0]));
    expect(await run(twins, rows, op, 'O/R#9')).toEqual(baseline);
  });

  // The tracker takes `r#9` as `o/r#9`, which names no task: a short key reaches only what its
  // exact expansion reaches, never the reviews task of another spelling. An anchor in another
  // column is refused the same either way, so the anchor row tells nothing here.
  it.each(OPS.filter(([name]) => !FULL_ONLY.has(name) && name !== 'task.order anchor'))(
    '%s does not fold a short key into a reviews task',
    async (...op) => {
      const rows: Seed[] = [
        ['gh', 'O/R#9', 'reviews'],
        ['gh', 'o/r#10'],
      ];
      expect(codeOf(await run(reviewing, rows, op, 'r#9'))).toBe(missCode(op[0]));
    },
  );

  it.each(OPS.filter(([, id]) => id === 'link.add'))(
    '%s folds a key only into a tracker task of the project it resolves to',
    async (...op) => {
      const rows: Seed[] = [
        ['rv', 'O/R#9', 'reviews'],
        ['gh', 'o/r#10'],
      ];
      expect(codeOf(await run(split, rows, op, 'o/r#9'))).toBe('not_found');
    },
  );

  it.each(['task.get', 'task.history'] as const)(
    '%s reads the row of an integration scope the stored spelling reads',
    async (id) => {
      const { store, outcome } = storeOf(twins);
      await seed(store, [
        ['gh2', 'o/r#9'],
        ['gh', 'o/r#9'],
      ]);
      await enrollIntegration(store, { projects: ['gh', 'gh2'] }, new Date(NOW), twins);
      const item = await store.db
        .selectFrom('operator_item')
        .select('id')
        .where('item_key', '=', 'token:watcher')
        .executeTakeFirstOrThrow();
      await scanTransaction(store, twins, (trx) =>
        decideTokenInTransaction(trx, item.id, 'approve', new Date(NOW)),
      );
      const read = (task: string) => outcome(id, { task }, 'integration:watcher');
      const baseline = await read('o/r#9');
      expect(codeOf(baseline)).toBe('ok');
      expect(await read('O/R#9')).toEqual(baseline);
      await store.close();
    },
  );

  it.each([
    ['task.get', {}, 'board task o/r#9'],
    ['task.get', { why: true }, 'board task o/r#9 --why'],
    ['task.history', {}, 'board task history o/r#9'],
  ] as const)('a Slack reply to %s %o hints the stored key', async (id, flags, hint) => {
    const { store, outcome } = storeOf(single);
    await seed(store, SINGLE);
    for (const task of ['O/R#9', 'r#9']) {
      const input = { task, ...flags };
      expect(commandReply(id, await outcome(id, input), input, 'UTC').cliHint).toBe(hint);
    }
    await store.close();
  });

  it('replays a stored call by its idempotency key and input as sent', async () => {
    const { store, outcome } = storeOf(single);
    await seed(store, SINGLE);
    const first = await outcome('comment.add', { task: 'O/R#9', text: 'A note' });
    expect(codeOf(first)).toBe('ok');
    expect(await outcome('comment.add', { task: 'O/R#9', text: 'A note' })).toEqual(first);
    const comments = await store.db.selectFrom('comment').select('id').execute();
    expect(comments).toHaveLength(1);
    expect(codeOf(await outcome('comment.add', { task: 'o/r#9', text: 'A note' }))).toBe(
      'idempotency_key_mismatch',
    );
    await store.close();
  });
});
