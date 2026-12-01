import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, type ActorId, type ColumnId } from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createBlockMutations,
  createOperationRegistry,
  createQuery,
  openStore,
  type Store,
} from '../../src/index.ts';
import { openBlock } from '../../src/app/blocks.ts';
import { taskSubject } from '../../src/app/subject.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { SLACK_ON } from '../support/config.ts';

// The addressees of blocks and comments on a reviews task: it has no curator and no worker, so
// only its agent-review orchestrator and the operator hear of it.

const NOW = Date.parse('2026-11-03T10:00:00.000Z');
const clock = { now: () => NOW };
const WORKER: ActorId = 'agent:web/worker-1';
const FREE_WORKER: ActorId = 'agent:free-web/worker-2';
const CURATOR: ActorId = 'agent:cur/cur-1';
const REVIEWER: ActorId = 'agent:rev/rev-1';
/** `proj` binds `rev` to agent-review; `free` runs the reviews flow with no orchestrator. */
const BOUND = 'o/r#12';
const UNBOUND = 'o/f#12';
/**
 * A project with the reviews flow on; its Spur project names start with `prefix`. The dev Done
 * column, which both flows share, is bound to `done`.
 */
const project = (id: string, repo: string, prefix: string, bound: boolean, done: string) => ({
  id,
  tracker: { type: 'github-issues', repo, label: 'board' },
  repos: [repo],
  operatorGithubLogin: 'operator',
  spurProjects: [
    { name: `${prefix}web`, role: 'worker' },
    { name: `${prefix}rev`, role: 'orchestrator' },
    { name: `${prefix}cur`, role: 'curator' },
  ],
  columns: [
    { id: 'todo' },
    { id: 'dev' },
    { id: 'review', orchestrator: `${prefix}rev` },
    { id: 'done', orchestrator: `${prefix}${done}` },
  ],
  flows: { reviews: { mode: 'on', ...(bound ? { orchestrator: `${prefix}rev` } : {}) } },
});
const config = configSchema.parse({
  projects: [
    project('proj', 'o/r', '', true, 'rev'),
    project('free', 'o/f', 'free-', false, 'cur'),
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
});
const ops = createBlockMutations(config);
const registry = createOperationRegistry({ config, clock, completeSince: new Map() });
const stores: Store[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

/** A reviews task in agent-review for each project, each with a linked worker session. */
async function seeded() {
  const store = openStore(join(mkdtempSync(join(tmpdir(), 'core-blocks-reviews-')), 'board.db'));
  stores.push(store);
  await store.transaction(async (trx) => {
    for (const [id, key, projectId] of [
      [1, BOUND, 'proj'],
      [2, UNBOUND, 'free'],
    ] as const) {
      await trx
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id,
          project: projectId,
          tracker_kind: 'pr',
          tracker_id: key,
          key,
          membership: 'active',
          archive_reason: null,
          flow: 'reviews',
          // A reviews column under the stored dev `ColumnId` type, as the dispatcher writes it.
          column: 'agent-review' as ColumnId,
          shadow_column: null,
          position: id,
        })
        .execute();
      await trx
        .insertInto('link')
        .values({
          ...sampleRows.link,
          id,
          task_id: id,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          session_id: `worker-${String(id)}`,
          role: 'worker',
        })
        .execute();
    }
  });
  const apply = createApply({ store, clock, config });
  const query = createQuery({ store, config, clock });
  let keys = 0;
  return {
    store,
    /** The comment IDs `inbox.get` lists for `actor`. */
    inboxComments: async (actor: ActorId) =>
      (await query(registry['inbox.get'], {}, actor)).comments.map((comment) => comment.id),
    /** Puts every task in `done`, the column both flows share. */
    done: () => store.db.updateTable('task').set({ column: 'done' }).execute(),
    ask: async (actor: ActorId, task = BOUND) =>
      (await apply(ops.ask, { task, text: 'Which head?' }, actor, `ask-${String(++keys)}`)).block,
    /** The addressee of a block `actor` opens: `code` comes from a return, so no op opens it. */
    opened: (actor: ActorId, type: 'code' | 'dependency' | 'needs_input', task = BOUND) =>
      store.transaction(async (trx) => {
        const row = await trx
          .selectFrom('task')
          .selectAll()
          .where('key', '=', task)
          .executeTakeFirstOrThrow();
        const ctx = { actor, at: new Date(NOW).toISOString() };
        return (await openBlock(trx, taskSubject(row), type, 'Needs work.', ctx, config))
          .addressee_role;
      }),
    escalate: async (actor: ActorId, block: string) =>
      (await apply(ops.escalate, { block }, actor, `escalate-${String(++keys)}`)).block,
    /** The addressee `comment.add` journals for the comment. */
    comment: async (actor: ActorId, task = BOUND, block?: string) => {
      const { comment } = await apply(
        ops.add,
        { task, text: 'A note.', ...(block === undefined ? {} : { block }) },
        actor,
        `comment-${String(++keys)}`,
      );
      const event = await store.db
        .selectFrom('event')
        .select('payload')
        .where('kind', '=', 'comment_added')
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(event.payload) as { comment: string; addressee: string };
      expect(payload.comment).toBe(comment.id);
      return payload.addressee;
    },
    /**
     * `author` asks on `task` in agent-review, the task moves to `column`, and the operator
     * answers: the answer comment's stored addressee and the roles of the rings it registered.
     */
    answered: async (author: ActorId, task: string, column: string) => {
      const block = await store.transaction(async (trx) => {
        const row = await trx
          .selectFrom('task')
          .selectAll()
          .where('key', '=', task)
          .executeTakeFirstOrThrow();
        const ctx = { actor: author, at: new Date(NOW).toISOString() };
        return openBlock(trx, taskSubject(row), 'needs_input', 'Which head?', ctx, config);
      });
      await store.db
        .updateTable('task')
        .set({ column: column as ColumnId })
        .where('key', '=', task)
        .execute();
      const { comment } = await apply(
        ops.answer,
        { block: `B${String(block.id)}`, text: 'The new one.' },
        'operator',
        `answer-${String(++keys)}`,
      );
      const event = await store.db
        .selectFrom('event')
        .select('payload')
        .where('kind', '=', 'comment_added')
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(event.payload) as { comment: string; addressee: string };
      expect(payload.comment).toBe(comment.id);
      const rings = await store.db
        .selectFrom('notification')
        .select('role')
        .where('kind', '=', 'answer')
        .where('block_id', '=', block.id)
        .execute();
      return { addressee: payload.addressee, rings: rings.map((ring) => ring.role) };
    },
    /** The ID of a comment without a block that `actor` adds to `task`. */
    note: async (actor: ActorId, task = BOUND) =>
      (await apply(ops.add, { task, text: 'A note.' }, actor, `note-${String(++keys)}`)).comment.id,
  };
}

describe('reviews flow addressees', () => {
  it('sends a question to the orchestrator, its own to the operator, and escalates past no curator', async () => {
    const board = await seeded();
    const fromWorker = await board.ask(WORKER);
    expect(fromWorker.addressee).toBe('orchestrator:agent-review');
    expect((await board.ask(CURATOR)).addressee).toBe('orchestrator:agent-review');
    expect((await board.ask(REVIEWER)).addressee).toBe('operator');
    expect((await board.escalate(REVIEWER, fromWorker.id)).addressee).toBe('operator');
    expect((await board.ask(FREE_WORKER, UNBOUND)).addressee).toBe('operator');
    const rung = await board.store.db
      .selectFrom('notification')
      .select('role')
      .distinct()
      .execute();
    expect(rung.map((row) => row.role).sort()).not.toContain('curator');
  });

  it('opens a system block to the orchestrator, else the operator, never the linked worker', async () => {
    const board = await seeded();
    expect(await board.opened('system', 'needs_input')).toBe('orchestrator:agent-review');
    expect(await board.opened('system', 'needs_input', UNBOUND)).toBe('operator');
  });

  it('sends code and dependency blocks to the orchestrator, else the operator', async () => {
    const board = await seeded();
    expect(await board.opened(WORKER, 'code')).toBe('orchestrator:agent-review');
    expect(await board.opened(WORKER, 'dependency')).toBe('orchestrator:agent-review');
    expect(await board.opened(REVIEWER, 'code')).toBe('operator');
    expect(await board.opened(FREE_WORKER, 'code', UNBOUND)).toBe('operator');
    expect(await board.opened(FREE_WORKER, 'dependency', UNBOUND)).toBe('operator');
  });

  it('addresses comments to the orchestrator, else the operator, with or without a block', async () => {
    const board = await seeded();
    expect(await board.comment('operator')).toBe('orchestrator:agent-review');
    expect(await board.comment(WORKER)).toBe('orchestrator:agent-review');
    expect(await board.comment(REVIEWER)).toBe('operator');
    expect(await board.comment('operator', UNBOUND)).toBe('operator');
    const asked = await board.ask(WORKER);
    expect(await board.comment('operator', BOUND, asked.id)).toBe('orchestrator:agent-review');
    expect(await board.comment(REVIEWER, BOUND, asked.id)).toBe('operator');
  });

  it('lists a comment without a block to the orchestrator in its inbox, never to the linked worker or the curator', async () => {
    const board = await seeded();
    const fromOperator = await board.note('operator');
    const fromWorker = await board.note(WORKER);
    const own = await board.note(REVIEWER);
    await board.note('operator', UNBOUND);
    expect(await board.inboxComments(REVIEWER)).toEqual([fromOperator, fromWorker]);
    expect(await board.inboxComments(WORKER)).toEqual([]);
    expect(await board.inboxComments(FREE_WORKER)).toEqual([]);
    expect(await board.inboxComments(CURATOR)).toEqual([]);
    expect(await board.inboxComments('agent:free-rev/rev-2')).toEqual([]);
    expect(await board.inboxComments(REVIEWER)).not.toContain(own);
    // No ring for any role: a comment without a block rings nobody.
    expect(await board.store.db.selectFrom('notification').selectAll().execute()).toEqual([]);
  });

  // An answer rings its author only for the role the author holds in the flow: a session of the
  // agent-review orchestrator in every column, never a worker or a curator, however linked.
  const ORCHESTRATOR = {
    addressee: 'orchestrator:agent-review',
    rings: ['orchestrator:agent-review'],
  };
  const NO_ROLE_BOUND = { addressee: 'orchestrator:agent-review', rings: [] };
  const NO_ROLE_UNBOUND = { addressee: 'operator', rings: [] };
  const OPERATOR = { addressee: 'operator', rings: [] };
  const authors = [
    ['reviews orchestrator session', BOUND, REVIEWER, ORCHESTRATOR],
    ['other review-project session', BOUND, 'agent:rev/rev-9', ORCHESTRATOR],
    ['project worker', BOUND, WORKER, NO_ROLE_BOUND],
    ['project curator', BOUND, CURATOR, NO_ROLE_BOUND],
    ['unknown agent', BOUND, 'agent:ghost/ghost-1', NO_ROLE_BOUND],
    ['operator', BOUND, 'operator', OPERATOR],
    ['unbound orchestrator-role session', UNBOUND, 'agent:free-rev/rev-2', NO_ROLE_UNBOUND],
    ['other unbound review-project session', UNBOUND, 'agent:free-rev/rev-3', NO_ROLE_UNBOUND],
    ['project worker', UNBOUND, FREE_WORKER, NO_ROLE_UNBOUND],
    ['project curator', UNBOUND, 'agent:free-cur/cur-2', NO_ROLE_UNBOUND],
    ['unknown agent', UNBOUND, 'agent:ghost/ghost-1', NO_ROLE_UNBOUND],
    ['operator', UNBOUND, 'operator', OPERATOR],
  ] as const;
  it.each(
    authors.flatMap(([kind, task, author, expected]) =>
      ['agent-review', 'author', 'approved', 'done'].map(
        (column) => [kind, task, column, author, expected] as const,
      ),
    ),
  )('answers a question by the %s on %s, moved to %s, for its role only', async (...row) => {
    const [, task, column, author, expected] = row;
    const board = await seeded();
    const { addressee, rings } = await board.answered(author as ActorId, task, column);
    expect({ addressee, rings }).toEqual(expected);
    expect(rings).not.toContain('worker');
    expect(rings).not.toContain('curator');
  });

  it('sends questions and system blocks on a task in done to the operator, never the dev Done orchestrator', async () => {
    const board = await seeded();
    await board.done();
    expect((await board.ask(WORKER)).addressee).toBe('operator');
    expect((await board.ask(FREE_WORKER, UNBOUND)).addressee).toBe('operator');
    expect(await board.opened('system', 'needs_input')).toBe('operator');
    expect(await board.opened('system', 'needs_input', UNBOUND)).toBe('operator');
    expect(await board.opened(WORKER, 'code')).toBe('orchestrator:agent-review');
    expect(await board.comment(WORKER)).toBe('orchestrator:agent-review');
    const rung = await board.store.db
      .selectFrom('notification')
      .select('role')
      .distinct()
      .execute();
    expect(rung.map((row) => row.role)).not.toContain('orchestrator:done');
    expect(rung.map((row) => row.role)).not.toContain('curator');
  });
});
