import {
  configSchema,
  type ActorId,
  type ColumnId,
  type Comment,
  type Config,
} from '@spur-board/contracts';
import type { KyselyPlugin } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createOperationRegistry,
  createQuery,
  identify,
  type CommandError,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { SLACK_ON } from '../support/config.ts';
import { liveSession } from '../support/conversation.ts';
import { openTempStore } from '../support/store.ts';

// One source for who reads a task comment: each test reads the mark (`unreadBy` of `task.get`)
// next to the `inbox.get` of every session the board accepts, and the two must name the same.

const AT = '2026-12-10T10:00:00.000Z';
const clock = { now: () => Date.parse(AT) };
const DEV = 'o/r#1';
const DEV_ARCHIVED = 'o/r#2';
const BOUND = 'o/r#3';
const BOUND_ARCHIVED = 'o/r#4';
const UNBOUND = 'o/f#5';
const GONE_DEV = 'o/g#6';
const GONE_REVIEWS = 'o/g#7';

const NOTIFY = [
  { id: 'todo' },
  { id: 'ready-for-dev', notify: 'cur' },
  { id: 'dev' },
  { id: 'done' },
];
const project = (id: string, repo: string, spur: string, orchestrator?: string) => ({
  id,
  tracker: { type: 'github-issues', repo, label: 'board' },
  repos: [repo],
  operatorGithubLogin: 'operator',
  spurProjects: [
    { name: spur, role: 'worker' },
    { name: 'rev', role: 'orchestrator' },
    { name: 'rev-b', role: 'orchestrator' },
    { name: 'boss', role: 'operator' },
    { name: 'cur', role: 'curator' },
  ],
  ...(id === 'proj' ? { columns: NOTIFY } : {}),
  flows: { reviews: { mode: 'on', ...(orchestrator === undefined ? {} : { orchestrator }) } },
});
const proj = (orchestrator?: string) => project('proj', 'o/r', 'web', orchestrator);
const boardOf = (...projects: ReturnType<typeof project>[]): Config =>
  configSchema.parse({
    projects,
    operator: { slack: 'operator' },
    slack: SLACK_ON,
    digest: { tz: 'UTC' },
  });
const free = project('free', 'o/f', 'free-web');
const gone = project('gone', 'o/g', 'gone-web', 'rev');
const config = boardOf(proj('rev'), free, gone);

type Snapshot = { spur: string; raw?: string; state?: string; ended?: true };
/** The sessions with a snapshot; `nosnap` is known to Spur only. */
const SESSIONS: Record<string, Snapshot> = {
  'w-1': { spur: 'web' },
  'w-2': { spur: 'web' },
  stopped: { spur: 'web', raw: 'stopped', state: 'stopped' },
  ended: { spur: 'web', ended: true },
  completed: { spur: 'web', raw: 'completed' },
  killed: { spur: 'web', state: 'killed' },
  unlinked: { spur: 'web' },
  banned: { spur: 'web' },
  foreign: { spur: 'free-web' },
  'gone-1': { spur: 'gone-web' },
  'rev-1': { spur: 'rev' },
  'rev-2': { spur: 'rev-b' },
  'boss-1': { spur: 'boss' },
};
const W1: ActorId = 'agent:web/w-1';
const W2: ActorId = 'agent:web/w-2';
const REV: ActorId = 'agent:rev/rev-1';
const REV_B: ActorId = 'agent:rev-b/rev-2';
const BOSS: ActorId = 'agent:boss/boss-1';
const ORCHESTRATOR = 'orchestrator:agent-review';

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

/** The board with every task and session; `links` are the sessions linked as workers of a task. */
async function board(links: Readonly<Record<string, readonly string[]>> = {}) {
  const { store } = openTempStore('core-comment-readers-');
  stores.push(store);
  const tasks = [
    [1, DEV, 'proj', 'dev', 'active'],
    [2, DEV_ARCHIVED, 'proj', 'dev', 'active'],
    [3, BOUND, 'proj', 'reviews', 'active'],
    [4, BOUND_ARCHIVED, 'proj', 'reviews', 'active'],
    [5, UNBOUND, 'free', 'reviews', 'active'],
    [6, GONE_DEV, 'gone', 'dev', 'active'],
    [7, GONE_REVIEWS, 'gone', 'reviews', 'active'],
  ] as const;
  await store.transaction(async (trx) => {
    for (const [id, key, projectId, flow, membership] of tasks) {
      await trx
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id,
          key,
          project: projectId,
          tracker_id: key,
          membership,
          archive_reason: null,
          flow,
          // A reviews column under the stored dev `ColumnId` type, as the dispatcher writes it.
          column: flow === 'reviews' ? ('agent-review' as ColumnId) : 'dev',
          shadow_column: null,
          position: id,
        })
        .execute();
      for (const session of links[key] ?? [])
        await trx
          .insertInto('link')
          .values({
            ...sampleRows.link,
            id: undefined,
            task_id: id,
            entity: 'session',
            repo: null,
            number: null,
            pr_state: null,
            session_id: session,
            role: 'worker',
            banned: session === 'banned' ? 1 : 0,
          })
          .execute();
    }
  });
  for (const [id, { spur, raw = 'running', state = 'running', ended }] of Object.entries(
    SESSIONS,
  )) {
    await liveSession(store, id, spur);
    await store.db
      .updateTable('session_snapshot')
      .set({ raw_state: raw, state, ended_at: ended === true ? AT : null })
      .where('id', '=', id)
      .execute();
  }
  let keys = 0;
  const key = () => `k${String(++keys)}`;
  /** The board running with `used`: a changed binding is a restart on the same store. */
  const running = (used: Config = config) => {
    const registry = createOperationRegistry({ config: used, clock, completeSince: new Map() });
    const query = createQuery({ store, config: used, clock });
    const apply = createApply({ store, config: used, clock });
    const comments = async (task: string) =>
      (await query(registry['task.get'], { task }, 'operator')).comments;
    const inbox = async (actor: ActorId) =>
      (await query(registry['inbox.get'], {}, actor)).comments.map(({ id }) => id);
    /** The actor of a session the board accepts, or null when it refuses the call. */
    const caller = (session: string) =>
      identify(
        {
          store,
          config: used,
          lookupSession: () => Promise.resolve({ project: 'web', status: 'running' }),
          verifyToken: () => Promise.resolve(null),
        },
        { session, authorization: undefined },
      ).catch((error: unknown) => {
        expect((error as CommandError).code).toBe('forbidden');
        return null;
      });
    /** The `C<n>` of every comment row the queries of `actor`'s `inbox.get` return. */
    const loaded = async (actor: ActorId) => {
      const ids = new Set<string>();
      const recorder: KyselyPlugin = {
        transformQuery: ({ node }) => node,
        transformResult: ({ result }) => {
          for (const row of result.rows)
            if ('acked_revision' in row) ids.add(`C${String(row['id'])}`);
          return Promise.resolve(result);
        },
      };
      await registry['inbox.get'].run(store.db.withPlugin(recorder), {}, actor);
      return [...ids];
    };
    return {
      comments,
      inbox,
      loaded,
      caller,
      add: async (actor: ActorId, task: string, block?: string) =>
        (
          await apply(
            registry['comment.add'],
            { task, text: 'A note.', ...(block === undefined ? {} : { block }) },
            actor,
            key(),
          )
        ).comment.id,
      edit: (actor: ActorId, comment: string) =>
        apply(registry['comment.edit'], { comment, text: 'Changed.' }, actor, key()),
      ack: (actor: ActorId, id: string, revision = 1) =>
        apply(registry['inbox.ack'], { entries: [{ id, revision }] }, actor, key()),
      ask: (actor: ActorId, task: string) =>
        apply(registry['block.ask'], { task, text: 'Why?' }, actor, key()),
      /**
       * The `unreadBy` of each comment without a block on `task`, after checking that it names
       * exactly the readers whose inbox lists the comment. `undefined` and `[]` both list nowhere.
       */
      marks: async (task: string): Promise<Record<string, Comment['unreadBy']>> => {
        const listing = new Map<string, Set<string>>();
        const list = async (actor: ActorId, name: string) => {
          for (const id of await inbox(actor)) {
            const names = listing.get(id) ?? new Set();
            listing.set(id, names.add(name));
          }
        };
        await list('operator', 'operator');
        for (const session of [...Object.keys(SESSIONS), 'nosnap']) {
          const actor = await caller(session);
          if (actor === null) continue;
          const reviews = used.projects.find(({ id }) => id === 'proj')?.flows?.reviews;
          const role =
            SESSIONS[session]?.spur === 'boss'
              ? 'operator'
              : SESSIONS[session]?.spur === reviews?.orchestrator
                ? ORCHESTRATOR
                : session === 'nosnap'
                  ? 'worker'
                  : actor;
          await list(actor, role);
        }
        const own = (await comments(task)).filter(({ block }) => block === null);
        for (const comment of own) {
          expect([...(comment.unreadBy ?? [])].sort(), comment.id).toEqual(
            [...(listing.get(comment.id) ?? [])].sort(),
          );
          // Empty exactly when the current revision was acknowledged.
          expect(comment.unreadBy?.length === 0).toBe(comment.ackedRevision === comment.revision);
        }
        return Object.fromEntries(own.map((comment) => [comment.id, comment.unreadBy]));
      },
    };
  };
  return {
    store,
    running,
    ...running(),
    archive: (key: string) =>
      store.db
        .updateTable('task')
        .set({ membership: 'archived', archive_reason: sampleRows.task.archive_reason })
        .where('key', '=', key)
        .execute(),
    denials: () =>
      store.db.selectFrom('event').select('actor').where('kind', '=', 'operation_denied').execute(),
  };
}

describe('readers of a comment on a dev task', () => {
  it('names the linked workers that can call the board, and drops the author', async () => {
    const sessions = [...Object.keys(SESSIONS), 'nosnap'].filter(
      (id) => id !== 'unlinked' && !id.startsWith('rev') && !id.startsWith('boss'),
    );
    const b = await board({ [DEV]: sessions, [DEV_ARCHIVED]: sessions });
    const everyone = [W1, W2, 'agent:web/stopped', 'worker'];
    const byToken = await b.add('operator', DEV);
    const byBoss = await b.add(BOSS, DEV);
    const byWorker = await b.add(W1, DEV);
    const byNosnap = await b.add('agent:web/nosnap', DEV);
    expect(await b.marks(DEV)).toEqual({
      [byToken]: everyone,
      [byBoss]: everyone,
      [byWorker]: everyone.filter((name) => name !== W1),
      [byNosnap]: everyone.filter((name) => name !== 'worker'),
    });
    const archived = await b.add('operator', DEV_ARCHIVED);
    await b.archive(DEV_ARCHIVED);
    expect(await b.marks(DEV_ARCHIVED)).toEqual({ [archived]: everyone });
  });

  it('has no mark when it waits for nobody', async () => {
    const b = await board({ [DEV]: ['w-1', 'banned', 'ended', 'completed', 'killed', 'foreign'] });
    const own = await b.add(W1, DEV);
    const other = await b.add('operator', DEV_ARCHIVED);
    expect(await b.marks(DEV)).toEqual({ [own]: undefined });
    expect(await b.marks(DEV_ARCHIVED)).toEqual({ [other]: undefined });
    expect((await b.comments(DEV))[0]).not.toHaveProperty('unreadBy');
  });

  it('is read by the first acknowledgement, new again after an edit, and stays read unlinked', async () => {
    const b = await board({ [DEV]: ['w-1', 'w-2'] });
    const id = await b.add('operator', DEV);
    expect(await b.marks(DEV)).toEqual({ [id]: [W1, W2] });
    await b.ack(W2, id);
    expect(await b.marks(DEV)).toEqual({ [id]: [] });
    await b.edit('operator', id);
    expect(await b.marks(DEV)).toEqual({ [id]: [W1, W2] });
    expect(await b.inbox(W1)).toEqual([id]);
    await b.ack(W1, id, 2);
    await b.store.db.updateTable('link').set({ banned: 1 }).execute();
    expect(await b.marks(DEV)).toEqual({ [id]: [] });
  });

  it('leaves a comment in a block without the field', async () => {
    const b = await board({ [DEV]: ['w-1'] });
    const { block } = await b.ask(W1, DEV);
    const reply = await b.add('operator', DEV, block.id);
    const task = await b.add('operator', DEV);
    const views = await b.comments(DEV);
    expect(views.find(({ id }) => id === reply)).not.toHaveProperty('unreadBy');
    expect(views.find(({ id }) => id === task)).toMatchObject({ unreadBy: [W1] });
  });

  it('adds the unlinked session an unread course note rings, its author included', async () => {
    const b = await board({ [DEV]: ['w-1'] });
    const { block } = await b.ask(W1, DEV);
    const toOther = await b.add('operator', DEV);
    const toAuthor = await b.add(W1, DEV);
    await b.store.transaction(async (trx) => {
      for (const [comment, recipient] of [
        [toOther, 'unlinked'],
        [toAuthor, 'w-1'],
      ] as const)
        await trx
          .insertInto('notification')
          .values({
            ...sampleRows.notification,
            id: undefined,
            source_key: `course-note:${comment.slice(1)}`,
            kind: 'answer',
            block_id: Number(block.id.slice(1)),
            comment_id: Number(comment.slice(1)),
            revision: 1,
            author_session: null,
            recipient_session: recipient,
            last_outbox_id: null,
          })
          .execute();
    });
    expect(await b.marks(DEV)).toEqual({ [toOther]: [W1, 'agent:web/unlinked'], [toAuthor]: [W1] });
    await b.ack('agent:web/unlinked', toOther);
    expect(await b.marks(DEV)).toEqual({ [toOther]: [], [toAuthor]: [W1] });
  });

  it('names only the session a column notice rings, never a linked worker', async () => {
    const b = await board({ [DEV]: ['w-1'] });
    await liveSession(b.store, 'cur-1', 'cur');
    const id = await b.add('operator', DEV);
    await b.store.db
      .insertInto('notification')
      .values({
        ...sampleRows.notification,
        source_key: 'notice:1:ready-for-dev:2',
        kind: 'notice',
        block_id: null,
        comment_id: Number(id.slice(1)),
        role: 'curator',
        recipient_session: null,
        last_outbox_id: null,
      })
      .execute();
    expect((await b.comments(DEV))[0]).not.toHaveProperty('unreadBy');
    await b.store.db.updateTable('notification').set({ recipient_session: 'cur-1' }).execute();
    expect((await b.comments(DEV))[0]?.unreadBy).toEqual(['agent:cur/cur-1']);
    expect([await b.inbox(W1), await b.inbox('agent:cur/cur-1')]).toEqual([[], [id]]);
    await b.ack('agent:cur/cur-1', id);
    expect((await b.comments(DEV))[0]?.unreadBy).toEqual([]);
  });
});

describe('readers of a comment on a reviews task', () => {
  it('names the orchestrator, or the operator for its own comments, never a linked worker', async () => {
    const b = await board({ [BOUND]: ['w-1'] });
    const byToken = await b.add('operator', BOUND);
    const byOrchestrator = await b.add(REV, BOUND);
    expect(await b.marks(BOUND)).toEqual({
      [byToken]: [ORCHESTRATOR],
      [byOrchestrator]: ['operator'],
    });
    expect(await b.inbox('operator')).toEqual([byOrchestrator]);
    expect(await b.inbox(BOSS)).toEqual([byOrchestrator]);
    await b.ack(BOSS, byOrchestrator);
    expect(await b.marks(BOUND)).toEqual({ [byToken]: [ORCHESTRATOR], [byOrchestrator]: [] });
  });

  it('names the operator without an orchestrator, except for an operator author', async () => {
    const b = await board();
    const byToken = await b.add('operator', UNBOUND);
    const byBoss = await b.add(BOSS, UNBOUND);
    const byWorker = await b.add('agent:free-web/foreign', UNBOUND);
    expect(await b.marks(UNBOUND)).toEqual({
      [byToken]: undefined,
      [byBoss]: undefined,
      [byWorker]: ['operator'],
    });
  });

  it('follows a changed binding for unread comments and keeps read ones read', async () => {
    const b = await board();
    const byRev = await b.add(REV, BOUND);
    const byRevB = await b.add(REV_B, BOUND);
    const read = await b.add(REV, BOUND);
    await b.ack('operator', read);
    expect(await b.marks(BOUND)).toEqual({
      [byRev]: ['operator'],
      [byRevB]: [ORCHESTRATOR],
      [read]: [],
    });
    expect(await b.running(boardOf(proj('rev-b'), free)).marks(BOUND)).toEqual({
      [byRev]: [ORCHESTRATOR],
      [byRevB]: ['operator'],
      [read]: [],
    });
    expect(await b.running(boardOf(proj(), free)).marks(BOUND)).toEqual({
      [byRev]: ['operator'],
      [byRevB]: ['operator'],
      [read]: [],
    });
  });

  it('names nobody on an archived task', async () => {
    const b = await board();
    const byToken = await b.add('operator', BOUND_ARCHIVED);
    const byOrchestrator = await b.add(REV, BOUND_ARCHIVED);
    await b.archive(BOUND_ARCHIVED);
    expect(await b.marks(BOUND_ARCHIVED)).toEqual({
      [byToken]: undefined,
      [byOrchestrator]: undefined,
    });
    await expect(b.ack('operator', byOrchestrator)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('the comments inbox.get loads', () => {
  it('leaves reviews tasks out for a worker, and loads them only where a role reads them', async () => {
    const b = await board({ [DEV]: ['w-1'], [BOUND]: ['w-1'] });
    const dev = await b.add('operator', DEV);
    const bound = await b.add('operator', BOUND);
    const unbound = await b.add('agent:free-web/foreign', UNBOUND);
    expect(await b.loaded(W1)).toEqual([dev]);
    expect(await b.loaded(W2)).toEqual([]);
    expect(await b.loaded(REV)).toEqual([bound]);
    expect(await b.loaded(REV_B)).toEqual([]);
    expect(await b.loaded('operator')).toEqual([bound, unbound]);
  });

  it('covers a Spur project that is the operator of one project and reviews for another', async () => {
    const b = await board();
    const toOperator = await b.add(REV, BOUND);
    await b.add('operator', BOUND);
    const toReviewer = await b.add('operator', UNBOUND);
    const reviewing = {
      ...free,
      spurProjects: [
        { name: 'free-web', role: 'worker' },
        { name: 'boss', role: 'orchestrator' },
      ],
      flows: { reviews: { mode: 'on', orchestrator: 'boss' } },
    };
    const both = b.running(boardOf(proj('rev'), reviewing));
    expect(await both.inbox(BOSS)).toEqual([toOperator, toReviewer]);
  });
});

describe('a project removed from the config', () => {
  it('has no reader on its dev and reviews tasks, and the token acks none of them', async () => {
    const b = await board({ [GONE_DEV]: ['gone-1'] });
    const dev = await b.add('operator', GONE_DEV);
    const reviews = await b.add(REV, GONE_REVIEWS);
    expect(await b.marks(GONE_DEV)).toEqual({ [dev]: ['agent:gone-web/gone-1'] });
    const without = b.running(boardOf(proj('rev'), free));
    expect(await without.marks(GONE_DEV)).toEqual({ [dev]: undefined });
    expect(await without.marks(GONE_REVIEWS)).toEqual({ [reviews]: undefined });
    await expect(without.ack('operator', reviews)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await b.denials()).toEqual([{ actor: 'operator' }]);
  });
});

describe('the operator token acknowledging a comment', () => {
  it('acks one addressed to the operator, read or not, and refuses a stale revision', async () => {
    const b = await board();
    const id = await b.add(REV, BOUND);
    await b.edit(REV, id);
    await expect(b.ack('operator', id, 1)).rejects.toMatchObject({
      code: 'stale_comment_revision',
    });
    expect(await b.marks(BOUND)).toEqual({ [id]: ['operator'] });
    expect(await b.ack('operator', id, 2)).toEqual({ acked: [id] });
    expect(await b.inbox('operator')).toEqual([]);
    expect(await b.marks(BOUND)).toEqual({ [id]: [] });
    expect(await b.ack('operator', id, 2)).toEqual({ acked: [id] });
    expect(await b.denials()).toEqual([]);
  });

  it('is refused any other comment with a denial row', async () => {
    const b = await board({ [DEV]: ['w-1'] });
    const { block } = await b.ask(REV, BOUND);
    const refused = [
      await b.add(W1, DEV),
      await b.add('operator', DEV),
      await b.add('operator', BOUND),
      await b.add('operator', UNBOUND),
      await b.add(REV, BOUND, block.id),
    ];
    for (const id of refused)
      await expect(b.ack('operator', id), id).rejects.toMatchObject({
        code: 'forbidden',
        hint: expect.stringContaining('C<number>') as string,
      });
    expect(await b.denials()).toEqual(refused.map(() => ({ actor: 'operator' })));
    const read = await b.store.db
      .selectFrom('comment')
      .select('id')
      .where('acked_revision', 'is not', null)
      .execute();
    expect(read).toEqual([]);
  });
});
