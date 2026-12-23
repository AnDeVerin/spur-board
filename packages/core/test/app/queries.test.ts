import {
  EVENT_KINDS,
  formatInstant,
  OPERATIONS,
  configSchema,
  type ActorId,
  type Config,
  sourceCursorSchema,
  type EventKind,
  type PrFacts,
  type SessionFacts,
  type TicketFacts,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  getStatus,
  type Store,
} from '../../src/index.ts';
import { withVia } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { closeTurns, openTurn } from '../../src/app/turns.ts';
import { openTempStore } from '../support/store.ts';
import { SLACK_ON } from '../support/config.ts';
import { refreshPrs } from '../../src/app/pr-refresh.ts';

const KEY = 'o/r#101';
const OTHER_KEY = 'x/y#202';
const AT = '2026-11-04T08:00:00.000Z';
const clock = { now: () => Date.parse(AT) };
const worker = 'agent:web/worker-1';
const orchestrator = 'agent:qa/qa-1';
const foreign = 'agent:other/worker-2';
const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [
        { name: 'web', role: 'worker' },
        { name: 'qa', role: 'orchestrator' },
      ],
      columns: [
        { id: 'todo', orchestrator: 'none' },
        { id: 'ready-for-dev', orchestrator: 'none' },
        { id: 'dev', orchestrator: 'qa' },
        { id: 'review', orchestrator: 'none' },
        { id: 'qa', orchestrator: 'none' },
        { id: 'ready-to-merge', orchestrator: 'none' },
        { id: 'done', orchestrator: 'none' },
      ],
    },
    {
      id: 'other',
      tracker: { type: 'github-issues', repo: 'x/y', milestone: 'M1' },
      repos: ['x/y'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'other', role: 'worker' }],
    },
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
});
const stores: Store[] = [];

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a registered operation');
  return value;
}

async function seeded(used: Config = config) {
  const store = openTempStore('board-queries-').store;
  stores.push(store);
  await store.transaction(async (trx) => {
    for (const [id, project, key] of [
      [1, 'board', KEY],
      [2, 'other', OTHER_KEY],
    ] as const) {
      await trx
        .insertInto('task')
        .values({
          id,
          project,
          key,
          tracker_kind: 'github-issues',
          tracker_id: String(id),
          membership: 'active',
          archive_reason: null,
          column: 'dev',
          shadow_column: null,
          created_at: AT,
          last_change_at: AT,
          terminal_at: null,
          archive_slot_at: null,
        })
        .execute();
    }
    await trx
      .insertInto('link')
      .values({
        task_id: 1,
        entity: 'session',
        repo: null,
        number: null,
        pr_state: null,
        session_id: 'worker-1',
        role: 'worker',
        source: 'manual',
        created_at: AT,
      })
      .execute();
  });
  const registry = createOperationRegistry({ config: used, clock, completeSince: new Map() });
  const query = createQuery({ store, config: used, clock });
  const apply = createApply({ store, config: used, clock });
  return { store, registry, query, apply };
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

describe('production query handlers', () => {
  it('reads the task view, all blocks and oldest-first untrusted comments', async () => {
    const { store, registry, query } = await seeded();
    await store.transaction(async (trx) => {
      for (const [id, state] of [
        [1, 'unblocked'],
        [2, 'open'],
      ] as const) {
        await trx
          .insertInto('block')
          .values({
            id,
            task_id: 1,
            type: 'needs_input',
            reason: `Question ${String(id)}`,
            author: worker,
            addressee_role: 'operator',
            target_column: null,
            state,
            outcome: state === 'open' ? null : 'done',
            outcome_reason: null,
            repeat_of: null,
            unblocked_by: state === 'open' ? null : 'operator',
            unblocked_at: state === 'open' ? null : AT,
            created_at: AT,
          })
          .execute();
        await trx
          .insertInto('comment')
          .values({
            id,
            task_id: 1,
            block_id: id,
            author: worker,
            text: `Text ${String(id)}`,
            revision: 1,
            conversation_ref: null,
            message_ref: null,
            acked_revision: null,
            created_at: AT,
            delivery_state: null,
          })
          .execute();
      }
      await trx
        .updateTable('task')
        .set({ membership: 'archived', archive_reason: 'manual' })
        .where('id', '=', 1)
        .execute();
    });
    const value = await query(required(registry['task.get']), { task: KEY }, worker);
    expect(value.task).toEqual({
      key: KEY,
      project: 'board',
      column: 'dev',
      membership: 'archived',
    });
    expect(value.blocks.map(({ id, state }) => [id, state])).toEqual([
      ['B1', 'unblocked'],
      ['B2', 'open'],
    ]);
    expect(value.comments.map(({ id, text, untrusted }) => [id, text, untrusted])).toEqual([
      ['C1', 'Text 1', true],
      ['C2', 'Text 2', true],
    ]);
    await expect(
      query(required(registry['task.get']), { task: 'o/r#999' }, worker),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      query(required(registry['task.history']), { task: 'o/r#999' }, worker),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      query(required(registry['task.get']), { task: 'B1' }, worker),
    ).rejects.toMatchObject({
      code: 'wrong_id_kind',
    });
    await expect(
      query(required(registry['task.history']), { task: 'B1' }, worker),
    ).rejects.toMatchObject({
      code: 'wrong_id_kind',
    });
  });

  it('reads a task added by its short GitHub issue key', async () => {
    const { registry, query, apply } = await seeded();
    const added = await apply(
      required(registry['task.add']),
      { task: 'r#303' },
      'operator',
      'add-short-key',
    );
    expect(added.task.key).toBe('o/r#303');
    const viewed = await query(required(registry['task.get']), { task: 'r#303' }, worker);
    expect(viewed.task).toEqual(added.task);
    const history = await query(required(registry['task.history']), { task: 'r#303' }, worker);
    expect(history.task).toEqual(added.task);
    expect(history.events.map(({ kind }) => kind)).toEqual(['task_added']);
  });

  it('returns every task event but task_reordered in journal order with an encoded actor and one-line summary', async () => {
    const { store, registry, query } = await seeded();
    await store.transaction(async (trx) => {
      for (const kind of EVENT_KINDS) {
        await trx
          .insertInto('event')
          .values({
            at: AT,
            project: 'board',
            task_id: 1,
            kind,
            actor: 'agent',
            actor_ref: JSON.stringify({ project: 'web', session: 'worker-1' }),
            payload: '{}',
            v: 1,
            request_id: null,
          })
          .execute();
      }
      await trx
        .insertInto('event')
        .values({
          at: AT,
          project: 'other',
          task_id: 2,
          kind: 'task_added',
          actor: 'system',
          actor_ref: null,
          payload: '{}',
          v: 1,
          request_id: null,
        })
        .execute();
    });
    const value = await query(required(registry['task.history']), { task: KEY }, worker);
    // The inserted task_reordered row is journaled but never listed.
    const listed = EVENT_KINDS.filter((kind) => kind !== 'task_reordered');
    expect(value.events.map(({ kind }) => kind)).toEqual(listed);
    expect(value.events).toHaveLength(EVENT_KINDS.length - 1);
    for (const event of value.events) {
      expect(event.actor).toBe(worker);
      expect(event.summary.trim()).not.toBe('');
      expect(event.summary).not.toMatch(/[\r\n]/);
    }
  });

  it('shows the via of web and Slack writes in task history', async () => {
    const { registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Which version?' },
      worker,
      'ask-1',
    );
    await withVia('web', () =>
      withVia('slack', () =>
        apply(
          required(registry['block.answer']),
          { block: asked.block.id, text: 'Use v2.' },
          'operator',
          'answer-1',
        ),
      ),
    );
    await withVia('web', () =>
      apply(
        required(registry['comment.add']),
        { task: KEY, text: 'Also update the README.' },
        'operator',
        'comment-1',
      ),
    );

    const { events } = await query(required(registry['task.history']), { task: KEY }, worker);

    const opened = events.find(({ kind }) => kind === 'block_opened');
    expect(opened).toBeDefined();
    expect(Object.keys(opened ?? {}).sort()).toEqual(['actor', 'at', 'kind', 'summary']);
    expect(events.find(({ kind }) => kind === 'block_unblocked')?.via).toBe('slack');
    // The question block.ask journals has no `via`; the answer and the web comment do.
    const comments = events.filter(({ kind }) => kind === 'comment_added');
    expect(comments.map((event) => 'via' in event)).toEqual([false, true, true]);
    expect(comments.map(({ via }) => via)).toEqual([undefined, 'slack', 'web']);
  });

  it('shows where each block of a task was answered', async () => {
    const { registry, query, apply } = await seeded();
    const ask = (n: number) =>
      apply(
        required(registry['block.ask']),
        { task: KEY, text: `Question ${String(n)}?` },
        worker,
        `ask-${String(n)}`,
      );
    const answer = (block: string, n: number) =>
      apply(
        required(registry['block.answer']),
        { block, text: `Answer ${String(n)}.` },
        'operator',
        `answer-${String(n)}`,
      );
    const [slack, web, plain, open] = [await ask(1), await ask(2), await ask(3), await ask(4)];
    await withVia('slack', () => answer(slack.block.id, 1));
    await withVia('web', () => answer(web.block.id, 2));
    await answer(plain.block.id, 3);

    const { blocks } = await query(required(registry['task.get']), { task: KEY }, worker);

    expect(blocks.map(({ id, state, answeredVia }) => [id, state, answeredVia])).toEqual([
      [slack.block.id, 'unblocked', 'slack'],
      [web.block.id, 'unblocked', 'web'],
      [plain.block.id, 'unblocked', null],
      [open.block.id, 'open', null],
    ]);
  });

  it("leaves out a question's opening comment and keeps every later reply", async () => {
    const { registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Which version?' },
      worker,
      'ask-1',
    );
    const block = asked.block.id;
    const read = async () => {
      const view = await query(required(registry['task.get']), { task: KEY }, worker);
      return { view, onBlock: view.comments.filter((comment) => comment.block === block) };
    };
    const opened = await read();
    expect(opened.view.blocks[0]?.reason).toBe('Which version?');
    expect(opened.onBlock).toEqual([]);

    await apply(
      required(registry['block.answer']),
      { block, text: 'Which version?' },
      orchestrator,
      'answer-1',
    );
    await apply(
      required(registry['block.followup']),
      { block, text: 'Pin it.' },
      'operator',
      'followup-1',
    );
    await apply(
      required(registry['comment.add']),
      { task: KEY, block, text: 'Which version?' },
      worker,
      'comment-1',
    );

    const { onBlock } = await read();
    expect(onBlock.map(({ author, text }) => [author, text])).toEqual([
      [orchestrator, 'Which version?'],
      ['operator', 'Pin it.'],
      [worker, 'Which version?'],
    ]);
    expect(onBlock.map(({ id }) => Number(id.slice(1)))).toEqual(
      onBlock.map(({ id }) => Number(id.slice(1))).sort((a, b) => a - b),
    );
  });

  it('reads a project block with its project and thread, without its opening comment', async () => {
    const { registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['project.ask']),
      { project: 'board', to: 'operator', text: 'Restart?' },
      worker,
      'ask-1',
    );
    const block = asked.block.id;
    await withVia('web', () =>
      apply(required(registry['block.answer']), { block, text: 'Yes.' }, 'operator', 'answer-1'),
    );
    await apply(
      required(registry['block.followup']),
      { block, text: 'Then report.' },
      'operator',
      'followup-1',
    );

    const value = await query(required(registry['block.get']), { block }, 'operator');

    expect(value.block).toMatchObject({
      id: block,
      task: null,
      project: 'board',
      state: 'unblocked',
      answeredVia: 'web',
    });
    expect(value.project).toBe('board');
    expect(value.comments.map(({ text, task }) => [text, task])).toEqual([
      ['Yes.', null],
      ['Then report.', null],
    ]);
  });

  it("reads a task block with its task's project", async () => {
    const { registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Which version?' },
      worker,
      'ask-1',
    );

    const value = await query(
      required(registry['block.get']),
      { block: asked.block.id },
      'operator',
    );

    expect(value.block.task).toBe(KEY);
    expect('project' in value.block).toBe(false);
    expect(value.block.answeredVia).toBeNull();
    expect(value.project).toBe('board');
    expect(value.comments).toEqual([]);
    await expect(
      query(required(registry['block.get']), { block: 'B999' }, 'operator'),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      query(required(registry['block.get']), { block: 'C1' }, 'operator'),
    ).rejects.toMatchObject({ code: 'wrong_id_kind' });
    await expect(
      query(required(registry['block.get']), { block: asked.block.id }, worker),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it("scopes an operator session to the block's project", async () => {
    const { store, registry, apply } = await seeded();
    const ask = (project: string, actor: ActorId) =>
      apply(
        required(registry['project.ask']),
        { project, to: 'operator', text: 'Restart?' },
        actor,
        `ask-${project}`,
      );
    const own = await ask('board', worker);
    const other = await ask('other', foreign);
    const scoped = configSchema.parse({
      ...config,
      projects: config.projects.map((project) =>
        project.id === 'board'
          ? {
              ...project,
              spurProjects: [...project.spurProjects, { name: 'ops', role: 'operator' }],
            }
          : project,
      ),
    });
    const local = createOperationRegistry({ config: scoped, clock, completeSince: new Map() });
    const read = createQuery({ store, config: scoped, clock });
    const ops = 'agent:ops/s1';

    const value = await read(required(local['block.get']), { block: own.block.id }, ops);

    expect(value.project).toBe('board');
    await expect(
      read(required(local['block.get']), { block: other.block.id }, ops),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('shows the current answer revision, acknowledges it, and shows an edited clarification', async () => {
    const { store, registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Which version?' },
      worker,
      'ask-1',
    );
    const answered = await apply(
      required(registry['block.answer']),
      { block: asked.block.id, text: 'Use v2.' },
      orchestrator,
      'answer-1',
    );
    const commentId = answered.comment.id;
    const first = await query(required(registry['inbox.get']), {}, worker);
    expect(first.comments).toEqual([
      expect.objectContaining({ id: commentId, revision: 1, text: 'Use v2.', untrusted: true }),
    ]);
    await apply(
      required(registry['comment.edit']),
      { comment: commentId, text: 'Use v3.' },
      orchestrator,
      'edit-1',
    );
    const edited = await query(required(registry['inbox.get']), {}, worker);
    expect(edited.comments).toEqual([
      expect.objectContaining({ id: commentId, revision: 2, text: 'Use v3.' }),
    ]);
    await apply(
      required(registry['inbox.ack']),
      { entries: [{ id: commentId, revision: 2 }] },
      worker,
      'ack-1',
    );
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([]);
    await apply(
      required(registry['comment.edit']),
      { comment: commentId, text: 'Use v4.' },
      orchestrator,
      'edit-2',
    );
    await apply(
      required(registry['comment.edit']),
      { comment: commentId, text: 'Use v5.' },
      orchestrator,
      'edit-3',
    );
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([
      expect.objectContaining({ id: commentId, revision: 4, text: 'Use v5.' }),
    ]);
    const commentNumber = Number(commentId.slice(1));
    const notices = () =>
      store.db
        .selectFrom('notification')
        .select(['revision', 'acked_at'])
        .where('comment_id', '=', commentNumber)
        .orderBy('revision')
        .execute();
    expect(
      (await notices()).filter(({ acked_at }) => acked_at === null).map(({ revision }) => revision),
    ).toEqual([3, 4]);
    await apply(
      required(registry['inbox.ack']),
      { entries: [{ id: commentId, revision: 4 }] },
      worker,
      'ack-2',
    );
    expect((await notices()).every(({ acked_at }) => acked_at !== null)).toBe(true);
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([]);
  });

  it('lists a task comment without a block for its linked worker until acknowledged', async () => {
    const { store, registry, query, apply } = await seeded();
    const posted = await apply(
      required(registry['comment.add']),
      { task: KEY, text: 'Please also update the README.' },
      'operator',
      'operator-task-comment',
    );
    const commentId = posted.comment.id;
    await apply(
      required(registry['comment.add']),
      { task: KEY, text: 'My own note.' },
      worker,
      'worker-task-comment',
    );
    expect(await store.db.selectFrom('notification').select('id').execute()).toEqual([]);
    const inbox = await query(required(registry['inbox.get']), {}, worker);
    expect(inbox.comments).toEqual([
      expect.objectContaining({
        id: commentId,
        block: null,
        revision: 1,
        text: 'Please also update the README.',
        untrusted: true,
      }),
    ]);
    expect((await query(required(registry['inbox.get']), {}, orchestrator)).comments).toEqual([]);
    await apply(
      required(registry['inbox.ack']),
      { entries: [{ id: commentId, revision: 1 }] },
      worker,
      'ack-task-comment',
    );
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([]);
    await apply(
      required(registry['comment.edit']),
      { comment: commentId, text: 'Please update both docs.' },
      'operator',
      'edit-task-comment',
    );
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([
      expect.objectContaining({ id: commentId, block: null, revision: 2 }),
    ]);
  });

  it('filters blocks by role and projects before returning inbox data', async () => {
    const { store, registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Review this?' },
      worker,
      'ask-1',
    );
    await store.transaction(async (trx) => {
      await trx
        .insertInto('block')
        .values({
          task_id: 1,
          type: 'needs_input',
          reason: 'Operator only',
          author: worker,
          addressee_role: 'operator',
          target_column: null,
          state: 'open',
          outcome: null,
          outcome_reason: null,
          repeat_of: null,
          unblocked_by: null,
          unblocked_at: null,
          created_at: AT,
        })
        .execute();
    });
    const inbox = await query(required(registry['inbox.get']), {}, orchestrator);
    expect(inbox.blocks.map(({ id }) => id)).toEqual([asked.block.id]);
    expect(inbox.blocks[0]?.addressee).toBe('orchestrator:dev');
    expect((await query(required(registry['inbox.get']), {}, worker)).blocks).toEqual([]);
    await expect(
      query(required(registry['inbox.get']), { project: 'other' }, worker),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      query(required(registry['task.get']), { task: OTHER_KEY }, worker),
    ).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      query(required(registry['task.history']), { task: OTHER_KEY }, worker),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      query(required(registry['task.get']), { task: KEY }, foreign),
    ).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      query(required(registry['task.history']), { task: KEY }, foreign),
    ).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      query(required(registry['inbox.get']), { project: 'board' }, foreign),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('lists the curator blocks of the project hq curates and the operator blocks of the others', async () => {
    const [board, other] = config.projects;
    if (board === undefined || other === undefined) throw new Error('Missing project');
    // hq is the board-wide operator, the curator of board, and the operator of other by its copy.
    const curated = configSchema.parse({
      ...config,
      projects: [
        { ...board, spurProjects: [...board.spurProjects, { name: 'hq', role: 'curator' }] },
        other,
      ],
      spurProjects: [{ name: 'hq', role: 'operator' }],
    });
    const { store, registry, query } = await seeded(curated);
    await store.transaction(async (trx) => {
      for (const [task_id, addressee_role] of [
        [1, 'curator'],
        [1, 'operator'],
        [2, 'operator'],
      ] as const) {
        await trx
          .insertInto('block')
          .values({
            task_id,
            type: 'needs_input',
            reason: `To ${addressee_role}`,
            author: worker,
            addressee_role,
            target_column: null,
            state: 'open',
            outcome: null,
            outcome_reason: null,
            repeat_of: null,
            unblocked_by: null,
            unblocked_at: null,
            created_at: AT,
          })
          .execute();
      }
    });
    const hq: ActorId = 'agent:hq/hq-1';
    const listed = async (input: { project?: string }) =>
      (await query(required(registry['inbox.get']), input, hq)).blocks.map(
        ({ id, task, addressee }) => ({ id, task, addressee }),
      );
    expect(await listed({})).toEqual([
      { id: 'B1', task: KEY, addressee: 'curator' },
      { id: 'B3', task: OTHER_KEY, addressee: 'operator' },
    ]);
    expect(await listed({ project: 'board' })).toEqual([
      { id: 'B1', task: KEY, addressee: 'curator' },
    ]);
  });

  it("acks a block after an answer as already handled and the asker's answer by the block id", async () => {
    const { store, registry, query, apply } = await seeded();
    const ack = required(registry['inbox.ack']);
    const B1 = { entries: [{ id: 'B1' }] };
    const reads = async () =>
      (
        await store.db
          .selectFrom('event')
          .select('kind')
          .where('kind', '=', 'doorbell_read')
          .execute()
      ).length;
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Review this?' },
      worker,
      'ask',
    );
    expect(asked.block.id).toBe('B1');
    const answered = await apply(
      required(registry['block.answer']),
      { block: 'B1', text: 'Yes.' },
      orchestrator,
      'answer',
    );
    const before = await reads();

    await expect(apply(ack, B1, orchestrator, 'ack-addressee')).resolves.toEqual({
      acked: ['B1'],
      alreadyHandled: ['B1'],
    });
    expect(await reads()).toBe(before);

    await expect(apply(ack, B1, worker, 'ack-asker')).resolves.toEqual({ acked: ['B1'] });
    expect((await query(required(registry['inbox.get']), {}, worker)).comments).toEqual([]);
    const comment = await store.db
      .selectFrom('comment')
      .select('acked_revision')
      .where('id', '=', Number(answered.comment.id.slice(1)))
      .executeTakeFirstOrThrow();
    expect(comment.acked_revision).toBe(1);
    await expect(apply(ack, B1, worker, 'ack-asker-again')).resolves.toEqual({
      acked: ['B1'],
      alreadyHandled: ['B1'],
    });

    await store.transaction(async (trx) => {
      await trx
        .insertInto('block')
        .values({
          id: 2,
          task_id: 1,
          type: 'needs_input',
          reason: 'Operator only',
          author: worker,
          addressee_role: 'operator',
          target_column: null,
          state: 'open',
          outcome: null,
          outcome_reason: null,
          repeat_of: null,
          unblocked_by: null,
          unblocked_at: null,
          created_at: AT,
        })
        .execute();
    });
    await expect(
      apply(ack, { entries: [{ id: 'B2' }] }, worker, 'ack-operator-block'),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it("acks the asker's answer by the id of an open block, then reports it already handled", async () => {
    const { store, registry, apply } = await seeded();
    const ack = required(registry['inbox.ack']);
    const B1 = { entries: [{ id: 'B1' }] };
    const blockRow = () =>
      store.db
        .selectFrom('notification')
        .select('acked_at')
        .where('block_id', '=', 1)
        .where('kind', '=', 'block')
        .executeTakeFirstOrThrow();
    await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Review this?' },
      worker,
      'ask',
    );
    const added = await apply(
      required(registry['comment.add']),
      { task: KEY, block: 'B1', text: 'Looking.' },
      orchestrator,
      'comment',
    );

    await expect(apply(ack, B1, worker, 'ack-asker')).resolves.toEqual({ acked: ['B1'] });
    expect((await blockRow()).acked_at).toBeNull();
    const comment = await store.db
      .selectFrom('comment')
      .select('acked_revision')
      .where('id', '=', Number(added.comment.id.slice(1)))
      .executeTakeFirstOrThrow();
    expect(comment.acked_revision).toBe(1);
    await expect(apply(ack, B1, worker, 'ack-asker-again')).resolves.toEqual({
      acked: ['B1'],
      alreadyHandled: ['B1'],
    });
    await expect(apply(ack, B1, 'agent:web/worker-2', 'ack-unlinked')).rejects.toMatchObject({
      code: 'forbidden',
    });

    await expect(apply(ack, B1, orchestrator, 'ack-addressee')).resolves.toEqual({
      acked: ['B1'],
    });
    expect((await blockRow()).acked_at).toBe(AT);
  });

  it('refuses a turn id that shares a block number', async () => {
    const { store, registry, query, apply } = await seeded();
    const asked = await apply(
      required(registry['block.ask']),
      { task: KEY, text: 'Review this?' },
      worker,
      'ask-1',
    );
    expect(asked.block.id).toBe('B1');
    for (const [entries, key] of [
      [[{ id: 'T1' }], 'ack-turn'],
      [[{ id: 'B1' }, { id: 'T1' }], 'ack-block-and-turn'],
    ] as const) {
      await expect(
        apply(required(registry['inbox.ack']), { entries: [...entries] }, orchestrator, key),
      ).rejects.toMatchObject({ code: 'not_found' });
    }
    const notices = await store.db
      .selectFrom('notification')
      .select('acked_at')
      .where('block_id', '=', 1)
      .execute();
    expect(notices).toEqual([{ acked_at: null }]);
    const events = await store.db.selectFrom('event').select('kind').execute();
    expect(events.filter(({ kind }) => kind === 'doorbell_read')).toEqual([]);

    const inbox = await query(required(registry['inbox.get']), {}, orchestrator);
    expect(inbox.turns).toEqual([]);
    const entry = OPERATIONS.find(({ id }) => id === 'inbox.get');
    expect(entry?.output.safeParse(inbox).success).toBe(true);
  });

  it('lists a turn to the role that may take it', async () => {
    const { store, registry, query, apply } = await seeded();
    const inboxGet = required(registry['inbox.get']);
    const output = OPERATIONS.find(({ id }) => id === 'inbox.get')?.output;
    const turnsFor = async (actor: Parameters<typeof query>[2]) => {
      const inbox = await query(inboxGet, {}, actor);
      expect(output?.safeParse(inbox).success).toBe(true);
      return inbox.turns;
    };
    const open = (taskId: number, reason: string) =>
      scanTransaction(store, config, async (trx) => {
        const task = await trx
          .selectFrom('task')
          .selectAll()
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow();
        return openTurn(trx, { task, reason, handed: [], at: new Date(AT), config });
      });
    await open(1, 'Review the PR');

    expect(await turnsFor(orchestrator)).toEqual([
      {
        id: 'T1',
        task: KEY,
        column: 'dev',
        addressee: 'orchestrator:dev',
        reason: 'Review the PR',
        handed: [],
        head: null,
        at: AT,
        taken: null,
      },
    ]);
    expect(await turnsFor(worker)).toEqual([]);
    expect(await turnsFor('operator')).toEqual([]);

    await expect(
      apply(required(registry['inbox.ack']), { entries: [{ id: 'T1' }] }, orchestrator, 'ack'),
    ).resolves.toEqual({ acked: ['T1'] });
    for (const actor of [orchestrator, 'agent:qa/qa-2'] as const) {
      expect(await turnsFor(actor)).toEqual([
        expect.objectContaining({ id: 'T1', taken: { by: orchestrator, at: AT } }),
      ]);
    }
    expect(await turnsFor(worker)).toEqual([]);

    expect((await open(2, 'Merge it')).role).toBe('operator');
    expect(await turnsFor('operator')).toEqual([]);
    expect(await turnsFor(foreign)).toEqual([]);

    await scanTransaction(store, config, async (trx) => {
      for (const taskId of [1, 2]) {
        await closeTurns(trx, { taskId, reason: 'moved', at: new Date(AT) });
      }
    });
    for (const actor of [orchestrator, 'agent:qa/qa-2', worker, foreign, 'operator'] as const) {
      expect(await turnsFor(actor)).toEqual([]);
    }
  });
});

describe('authorized task PR refresh', () => {
  async function linked() {
    const ctx = await seeded();
    await ctx.store.db
      .insertInto('link')
      .values({
        task_id: 1,
        entity: 'pr',
        repo: 'o/r',
        number: 7,
        pr_state: 'active',
        pr_open: 0,
        session_id: null,
        role: null,
        source: 'manual',
        created_at: AT,
      })
      .execute();
    return ctx;
  }
  it('refreshes all linked refs outside the query transaction and reauthorizes after preparation', async () => {
    const { store, query } = await linked();
    let calls = 0;
    const registry = createOperationRegistry({
      config,
      clock,
      completeSince: new Map(),
      prPoller: () => async (_source, ref) => {
        calls++;
        expect(ref.number).toBe(7);
        // This transaction would deadlock if prepare held the query's transaction.
        await store.transaction(async (trx) => {
          await trx.deleteFrom('link').where('entity', '=', 'session').execute();
        });
        return { ok: false, error: { kind: 'timeout', message: 'Timeout' } };
      },
    });
    await expect(
      query(registry['task.get'], { task: KEY, refresh: true }, foreign),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(calls).toBe(0);
    await expect(
      query(registry['task.get'], { task: 'o/r#999', refresh: true }, 'operator'),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(calls).toBe(0);
    // includePrFacts adds no grant and no target.
    await expect(
      query(registry['task.get'], { task: KEY, includePrFacts: true }, foreign),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      query(registry['task.get'], { task: 'o/r#999', includePrFacts: true }, 'operator'),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(calls).toBe(0);
    await expect(
      query(registry['task.get'], { task: KEY, refresh: true }, worker),
    ).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(calls).toBe(1);
    const success = createOperationRegistry({
      config,
      clock,
      completeSince: new Map(),
      prPoller: () => async () => {
        await store.transaction(async (trx) => {
          await trx.updateTable('task').set({ project: 'other' }).where('id', '=', 1).execute();
        });
        // A successful result is sufficient for this authorization boundary test.
        return { ok: true, value: { status: 'ok', facts: refreshFact, observedAt: AT } };
      },
    });
    await store.db
      .insertInto('link')
      .values({
        task_id: 1,
        entity: 'session',
        repo: null,
        number: null,
        pr_state: null,
        session_id: 'worker-1',
        role: 'worker',
        source: 'manual',
        created_at: AT,
      })
      .execute();
    await expect(
      query(success['task.get'], { task: KEY, refresh: true }, worker),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('clears only recovered PR miss evidence after an explicit refresh finds merged facts', async () => {
    const { store, query } = await linked();
    const core = createObservationCore({ store, config, clock });
    const source = 'github:board:o/r';
    const ref = { kind: 'pr' as const, repo: 'o/r', number: 7 };
    const unrelated = { kind: 'pr' as const, repo: 'o/r', number: 8 };
    await core.observe(source, {
      batch: {
        source,
        observedAt: AT,
        complete: true,
        cursor: sourceCursorSchema.parse('saved-cursor'),
        items: [],
        entities: [
          { ref, status: 'not_found' },
          { ref: unrelated, status: 'no_access' },
        ],
      },
      effectiveComplete: true,
      state: { lastCompleteAt: AT, gone: [ref, unrelated] },
      outcomes: [
        { ref, misses: 3, gone: true },
        { ref: unrelated, misses: 4, gone: true },
      ],
    });
    await core.reportSourceState('github:other:x/y', { gone: [] });
    await store.db
      .insertInto('source_miss')
      .values({
        source: 'github:other:x/y',
        ref_key: 'pr:x/y#7',
        ref: JSON.stringify({ kind: 'pr', repo: 'x/y', number: 7 }),
        misses: 5,
        gone: 1,
        outcome: 'not_found',
      })
      .execute();
    await core.reportSourceState('github-issues:board:o/r', { gone: [] });
    await store.db
      .insertInto('source_miss')
      .values({
        source: 'github-issues:board:o/r',
        ref_key: `ticket:github-issues:board:o/r:${KEY}`,
        ref: JSON.stringify({ kind: 'ticket', trackerId: 'github-issues:board:o/r', key: KEY }),
        misses: 6,
        gone: 1,
        outcome: 'no_access',
      })
      .execute();
    const otherMisses = await store.db
      .selectFrom('source_miss')
      .selectAll()
      .where('ref_key', '!=', 'pr:o/r#7')
      .orderBy('source')
      .execute();
    const sourceState = await store.db
      .selectFrom('source_state')
      .selectAll()
      .where('source', '=', source)
      .executeTakeFirstOrThrow();
    const status = () => getStatus({ store, config, clock, completeSince: core.completeSince });
    expect(
      (await status()).items.some(
        (item) => item.summary === `${KEY}: linked pull request not_found`,
      ),
    ).toBe(true);
    let calls = 0;
    const registry = createOperationRegistry({
      config,
      clock,
      completeSince: core.completeSince,
      prPoller: () => async (requestedSource, requestedRef) => {
        calls++;
        expect(requestedSource).toBe(source);
        expect(requestedRef).toEqual(ref);
        // The runner commits successful demand facts without absence outcomes or poll progress.
        await core.observe(source, {
          batch: {
            source,
            observedAt: AT,
            complete: false,
            items: [{ kind: 'pr', facts: refreshFact }],
            entities: [{ ref, status: 'ok' }],
          },
          effectiveComplete: false,
          state: { lastCompleteAt: AT, gone: [ref, unrelated] },
          outcomes: [],
        });
        return { ok: true, value: { status: 'ok', facts: refreshFact, observedAt: AT } };
      },
    });
    // includePrFacts alone reads the store: no poll, no event, the PR not observed yet.
    const eventCount = async () =>
      (await store.db.selectFrom('event').select('id').execute()).length;
    const eventsBefore = await eventCount();
    expect(
      (await query(registry['task.get'], { task: KEY, includePrFacts: true }, 'operator')).prFacts,
    ).toEqual([{ repo: 'o/r', number: 7, facts: null, summary: null }]);
    expect(calls).toBe(0);
    expect(await eventCount()).toBe(eventsBefore);
    const refreshed = await query(
      registry['task.get'],
      { task: KEY, refresh: true, includePrFacts: true },
      'operator',
    );
    expect(calls).toBe(1);
    expect(refreshed.prFacts?.[0]?.facts).toMatchObject({
      state: 'merged',
      headSha: refreshFact.headSha,
    });
    expect(refreshed.prFacts?.[0]?.summary).not.toBeNull();
    expect(
      (await status()).items.some(
        (item) => item.summary === `${KEY}: linked pull request not_found`,
      ),
    ).toBe(false);
    expect(
      await store.db.selectFrom('source_miss').selectAll().orderBy('source').execute(),
    ).toEqual(otherMisses);
    expect(
      await store.db
        .selectFrom('source_state')
        .selectAll()
        .where('source', '=', source)
        .executeTakeFirstOrThrow(),
    ).toEqual(sourceState);
    expect(core.completeSince.get(source)).toBe(AT);
    const ordinary = await core.context(source);
    expect(ordinary.observe.prs).toEqual([]);
    expect(ordinary.terminalPrs).toEqual([{ ref, state: 'merged' }]);
    expect(ordinary.prRechecks).toEqual([]);
    // Even an identical PR ref reported by a different source retains its own evidence.
    const foreignMiss = {
      source: 'github:other:x/y',
      ref_key: 'pr:o/r#7',
      ref: JSON.stringify(ref),
      misses: 3,
      gone: 1 as const,
      outcome: 'not_found' as const,
      confirmed_missing_at: null,
    };
    await store.db.insertInto('source_miss').values(foreignMiss).execute();
    await query(registry['task.get'], { task: KEY, refresh: true }, 'operator');
    expect(calls).toBe(2);
    expect(
      await store.db
        .selectFrom('source_miss')
        .selectAll()
        .where('source', '=', foreignMiss.source)
        .where('ref_key', '=', foreignMiss.ref_key)
        .executeTakeFirst(),
    ).toEqual(foreignMiss);
    expect(
      await store.db
        .selectFrom('source_miss')
        .selectAll()
        .where('source', '=', source)
        .where('ref_key', '=', foreignMiss.ref_key)
        .execute(),
    ).toEqual([]);
  });
  it('fails visibly when the poller is missing rather than returning cached facts', async () => {
    const { query, registry } = await linked();
    await expect(
      query(registry['task.get'], { task: KEY, refresh: true }, 'operator'),
    ).rejects.toMatchObject({ code: 'github_unavailable' });
    await expect(query(registry['task.get'], { task: KEY }, 'operator')).resolves.toHaveProperty(
      'task.key',
      KEY,
    );
  });
});

const refreshFact = {
  repo: 'o/r',
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  title: 'Work',
  author: 'worker',
  headSha: 'a'.repeat(40),
  headBranch: 'work',
  state: 'merged' as const,
  draft: false,
  mergeable: 'unknown' as const,
  mergeState: 'unknown' as const,
  requiredChecks: [],
  checks: [],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [],
  ticketKeys: [],
  updatedAt: AT,
};

it('shares one ten-second deadline across distinct PR refreshes and deduplicates refs', async () => {
  vi.useFakeTimers();
  try {
    const ref = { kind: 'pr' as const, repo: 'o/r', number: 7 };
    const calls: number[] = [];
    const pending = refreshPrs(
      config,
      'board',
      [ref, ref, { ...ref, number: 8 }],
      async (_source, _ref, options) => {
        calls.push(options.timeoutMs);
        if (calls.length === 1) {
          vi.setSystemTime(Date.now() + 7_000);
          return { ok: true, value: { status: 'ok', facts: refreshFact, observedAt: AT } };
        }
        return new Promise(() => {});
      },
    );
    const rejected = expect(pending).rejects.toMatchObject({ code: 'github_unavailable' });
    await vi.advanceTimersByTimeAsync(3_000);
    await rejected;
    expect(calls).toEqual([10_000, 3_000]);
  } finally {
    vi.useRealTimers();
  }
});

it('task.get and detailed status expose known reset facts and clear them only on observed recovery', async () => {
  const { store, registry, query } = await seeded();
  const core = createObservationCore({ store, config, clock });
  const reset = '2026-11-04T07:00:00.000Z';
  const base = {
    id: 'worker-1',
    spurProject: 'web',
    branch: null,
    pr: null,
    links: {},
    lifecycle: 'running' as const,
    healthSince: AT,
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
  };
  async function observe(health: 'rate_limited' | 'working', rateLimitResetAt?: string) {
    await core.observe('spur', {
      batch: {
        source: 'spur',
        complete: true,
        observedAt: AT,
        sessionTransitions: [],
        items: [
          {
            kind: 'session',
            facts: {
              ...base,
              health,
              ...(rateLimitResetAt === undefined ? {} : { rateLimitResetAt }),
            },
          },
        ],
        entities: [],
      },
      effectiveComplete: true,
      outcomes: [],
      state: { lastCompleteAt: AT, gone: [] },
    });
  }
  const taskGet = required(registry['task.get']);
  await observe('rate_limited', reset);
  const known = await query(taskGet, { task: KEY }, 'operator');
  expect(known.sessions).toEqual([
    { ...base, health: 'rate_limited', rateLimitResetAt: reset, source: 'spur', links: [] },
  ]);
  expect(OPERATIONS.find(({ id }) => id === 'task.get')?.output.safeParse(known).success).toBe(
    true,
  );
  const detail = await getStatus(
    { store, config, clock, completeSince: core.completeSince },
    { detail: true },
  );
  expect(detail.tasks.find(({ key }) => key === KEY)?.sessions).toContainEqual(
    expect.objectContaining({ rateLimitResetAt: reset, health: 'rate_limited' }),
  );
  await observe('rate_limited');
  expect((await query(taskGet, { task: KEY }, 'operator')).sessions?.[0]).not.toHaveProperty(
    'rateLimitResetAt',
  );
  await observe('working');
  expect((await query(taskGet, { task: KEY }, 'operator')).sessions?.[0]).toMatchObject({
    health: 'working',
  });
  expect((await query(taskGet, { task: KEY }, 'operator')).sessions?.[0]).not.toHaveProperty(
    'rateLimitResetAt',
  );
  await store.transaction((trx) =>
    trx.updateTable('link').set({ banned: 1 }).where('entity', '=', 'session').execute(),
  );
  expect((await query(taskGet, { task: KEY }, 'operator')).sessions).toEqual([]);
});

describe('task history summaries', () => {
  it('projects a real manual move with literal storage and a normalized history summary', async () => {
    const { store, registry, query, apply } = await seeded();
    await store.db.updateTable('task').set({ column: 'todo' }).where('id', '=', 1).execute();
    await store.db.deleteFrom('link').where('task_id', '=', 1).execute();
    const reason = '  keep  spaces\t\r\n<script> <!chan\u006eel> <@U123> *bold* `code` &  ';
    await withVia('web', () =>
      apply(
        registry['task.move'],
        { mode: 'manual', task: KEY, column: 'ready-for-dev', reason },
        'operator',
        'manual-history',
      ),
    );
    const stored = await store.db
      .selectFrom('event')
      .selectAll()
      .where('kind', '=', 'task_manually_moved')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(stored.payload)).toEqual({ from: 'todo', to: 'ready-for-dev', reason });
    const detail = await query(registry['task.get'], { task: KEY, why: true }, worker);
    expect(detail.why?.moves.at(-1)).toMatchObject({
      reason: 'manual',
      text: reason,
      actor: 'operator',
    });
    const history = await query(registry['task.history'], { task: KEY }, worker);
    expect(history.events.at(-1)).toMatchObject({
      kind: 'task_manually_moved',
      actor: 'operator',
      via: 'web',
      summary: `Manually moved todo → ready-for-dev: ${reason}`.replace(/\s+/g, ' ').trim(),
    });
    expect(history.events.every((event) => !/[\r\n]/.test(event.summary))).toBe(true);
  });
  const SHA = 'abcdef1'.padEnd(40, '0');
  const pr: PrFacts = {
    repo: 'o/r',
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    title: 'Work',
    author: 'worker',
    headSha: SHA,
    headBranch: 'feature',
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: ['o/r#101'],
    updatedAt: AT,
  };
  const session: SessionFacts = {
    id: 'worker-1',
    spurProject: 'web',
    branch: 'a',
    pr: null,
    links: {},
    lifecycle: 'running',
    health: 'working',
    healthSince: AT,
    lastActivityAt: AT,
    endedAt: null,
    endReason: null,
  };
  const ticket: TicketFacts = {
    trackerId: 'github-issues:board:o/r',
    id: 'node-101',
    key: 'o/r#101',
    title: 'A ticket',
    status: 'open',
    assignee: null,
    sprint: null,
    labels: [],
    inFilter: true,
    url: 'https://github.com/o/r/issues/101',
    updatedAt: AT,
  };
  const LATER = '2026-11-04T09:00:00.000Z';
  const check = (
    name: string,
    state: PrFacts['checks'][number]['state'],
    completedAt: string | null = null,
  ) => ({ name, state, completedAt });
  const run = (name: string, completedAt: string | null = null) => ({ name, completedAt });
  const checks = (all: PrFacts['checks'], required: PrFacts['checks'] = []) => ({
    repo: 'o/r',
    pr: 7,
    from: null,
    to: JSON.stringify([all, required]),
    sha: SHA,
  });
  type Row = readonly [kind: EventKind, payload: unknown, at?: string];

  async function history(rows: readonly Row[]) {
    const { store, registry, query } = await seeded();
    await store.transaction(async (trx) => {
      for (const [kind, payload, at = AT] of rows) {
        await trx
          .insertInto('event')
          .values({
            at,
            project: 'board',
            task_id: 1,
            kind,
            actor: 'system',
            actor_ref: null,
            payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
            v: 1,
            request_id: null,
          })
          .execute();
      }
    });
    return (await query(required(registry['task.history']), { task: KEY }, worker)).events;
  }

  it.each<{ name: string; rows: readonly Row[]; summary: string }>([
    {
      name: 'a session end',
      rows: [
        [
          'session_state_changed',
          { session: 'worker-1', from: 'running', to: 'killed', endReason: 'kill' },
        ],
      ],
      summary: 'Session worker-1: running → killed, ended (killed)',
    },
    {
      name: 'a session state with no previous state',
      rows: [['session_state_changed', { session: 'worker-1', from: null, to: 'running' }]],
      summary: 'Session worker-1: running',
    },
    {
      name: 'a session state equal to the previous one',
      rows: [
        [
          'session_state_changed',
          { session: 'worker-1', from: 'running', to: 'running', endReason: 'vanished' },
        ],
      ],
      summary: 'Session worker-1: running, ended (vanished)',
    },
    {
      name: 'all green checks',
      rows: [['checks_changed', checks([check('lint', 'success'), check('test', 'neutral')])]],
      summary: 'Checks on o/r#7: 2/2 green',
    },
    {
      name: 'pending checks without skipped ones',
      rows: [
        [
          'checks_changed',
          checks([check('lint', 'success'), check('test', 'pending'), check('docs', 'skipped')]),
        ],
      ],
      summary: 'Checks on o/r#7: 1/2 green, 1 pending',
    },
    {
      name: 'a skipped required check as green',
      rows: [
        ['checks_changed', checks([], [check('build', 'success'), check('frontend', 'skipped')])],
      ],
      summary: 'Checks on o/r#7: 2/2 green',
    },
    {
      name: 'more than three failed required checks',
      rows: [
        [
          'checks_changed',
          checks(
            [check('extra', 'failure')],
            [
              check('a', 'failure'),
              check('b', 'error'),
              check('ok', 'success'),
              check('c', 'cancelled'),
              check('d', 'timed_out'),
            ],
          ),
        ],
      ],
      summary: 'Checks on o/r#7: 4 failed: a, b, c +1 more',
    },
    {
      name: 'a cancelled check waiting for a new run',
      rows: [
        ['checks_changed', { ...checks([], [check('ci', 'cancelled')]), waiting: [run('ci')] }],
      ],
      summary: 'Checks on o/r#7: 0/1 green, 1 pending; ci cancelled, waiting for a new run',
    },
    {
      name: 'a waiting cancel beside a real failure',
      rows: [
        [
          'checks_changed',
          {
            ...checks([], [check('ci', 'cancelled'), check('lint', 'failure')]),
            waiting: [run('ci')],
          },
        ],
      ],
      summary: 'Checks on o/r#7: 1 failed: lint; ci cancelled, waiting for a new run',
    },
    {
      name: 'a cancel confirmed as red',
      rows: [
        ['checks_changed', { ...checks([], [check('ci', 'cancelled')]), confirmed: [run('ci')] }],
      ],
      summary: 'Checks on o/r#7: 1 failed: ci; ci cancelled, now counts as red',
    },
    {
      name: 'a confirmed and a waiting cancel in one row',
      rows: [
        [
          'checks_changed',
          {
            ...checks([], [check('a', 'cancelled'), check('b', 'cancelled')]),
            confirmed: [run('a')],
            waiting: [run('b')],
          },
        ],
      ],
      summary:
        'Checks on o/r#7: 1 failed: a; a cancelled, now counts as red; b cancelled, waiting for a new run',
    },
    {
      name: 'a waiting cancel outside the counted checks',
      rows: [
        [
          'checks_changed',
          {
            ...checks([check('e2e', 'cancelled')], [check('ci', 'success')]),
            waiting: [run('e2e')],
          },
        ],
      ],
      summary: 'Checks on o/r#7: 1/1 green',
    },
    {
      name: 'two runs of one name, one confirmed and one waiting',
      rows: [
        [
          'checks_changed',
          {
            ...checks([], [check('test', 'cancelled', AT), check('test', 'cancelled', LATER)]),
            confirmed: [run('test', AT)],
            waiting: [run('test', LATER)],
          },
        ],
      ],
      summary:
        'Checks on o/r#7: 1 failed: test; test cancelled, now counts as red; test cancelled, waiting for a new run',
    },
    {
      name: 'an optional run confirmed while the required run of its name waits',
      rows: [
        [
          'checks_changed',
          {
            ...checks([check('test', 'cancelled', AT)], [check('test', 'cancelled', LATER)]),
            confirmed: [run('test', AT)],
            waiting: [run('test', LATER)],
          },
        ],
      ],
      summary: 'Checks on o/r#7: 0/1 green, 1 pending; test cancelled, waiting for a new run',
    },
    {
      name: 'a waiting run of another completion time',
      rows: [
        [
          'checks_changed',
          { ...checks([], [check('ci', 'cancelled', LATER)]), waiting: [run('ci', AT)] },
        ],
      ],
      summary: 'Checks on o/r#7: 1 failed: ci',
    },
    {
      name: 'no checks',
      rows: [['checks_changed', checks([check('docs', 'skipped')])]],
      summary: 'Checks on o/r#7: none',
    },
    {
      name: 'unreadable checks',
      rows: [['checks_changed', { ...checks([]), to: 'not json' }]],
      summary: 'Checks changed',
    },
    {
      name: 'a new head',
      rows: [['head_moved', { repo: 'o/r', pr: 7, from: null, to: SHA }]],
      summary: 'New head abcdef1 on o/r#7',
    },
    {
      name: 'a mergeability change',
      rows: [['mergeable_changed', { repo: 'o/r', pr: 7, from: 'mergeable', to: 'conflicting' }]],
      summary: 'Mergeable on o/r#7: mergeable → conflicting',
    },
    {
      name: 'a PR state change',
      rows: [['pr_state_changed', { repo: 'o/r', pr: 7, from: 'open', to: 'merged' }]],
      summary: 'PR o/r#7: open → merged',
    },
    {
      name: 'a first ticket status',
      rows: [['ticket_status_changed', { from: null, to: 'open' }]],
      summary: 'Ticket status: open',
    },
    {
      name: 'a ticket status change',
      rows: [['ticket_status_changed', { from: 'open', to: 'closed' }]],
      summary: 'Ticket status: open → closed',
    },
    {
      name: 'a review',
      rows: [['review_submitted', { repo: 'o/r', pr: 7, reviewer: 'rev', state: 'approved' }]],
      summary: 'Review by rev on o/r#7: approved',
    },
    {
      name: "the operator's own review",
      rows: [
        [
          'review_submitted',
          { repo: 'o/r', pr: 7, reviewer: 'me', state: 'approved', operatorReview: true },
        ],
      ],
      summary: "Review by me on o/r#7: approved, the operator's own review",
    },
    {
      name: 'a review round opened, with what started it',
      rows: [
        [
          'turn_opened',
          {
            turn: 'T7',
            column: 'agent-review',
            addressee: 'orchestrator:agent-review',
            reason: 'review due on abc1234',
            startedBy: 're_request',
          },
        ],
      ],
      summary:
        'Turn T7 opened in agent-review for orchestrator:agent-review: review due on abc1234 (re_request)',
    },
    {
      name: 'a turn opened without a round starter',
      rows: [
        ['turn_opened', { turn: 'T7', column: 'dev', addressee: 'worker', reason: 'dev: no_pr' }],
      ],
      summary: 'Turn T7 opened in dev for worker: dev: no_pr',
    },
    {
      name: 'a review request on a PR of the task',
      rows: [['review_requested', { repo: 'o/r', pr: 7, reviewer: 'rev' }]],
      summary: 'Review requested from rev on PR o/r#7: the pull request stays on this task',
    },
    {
      name: 'an external change-request round',
      rows: [['external_round', { repo: 'o/r', pr: 7, head: SHA, reviewer: 'rev' }]],
      summary: `External change request by rev on o/r#7 at ${SHA.slice(0, 7)}: a course-check round`,
    },
    {
      name: 'a move with reason and gates',
      rows: [
        [
          'task_moved',
          { from: 'review', to: 'dev', reason: 'gate_broken', gate: ['checks_red', 'conflict'] },
        ],
      ],
      summary: 'Moved review → dev: gate_broken (checks_red, conflict)',
    },
    {
      name: 'a merged move naming its PR',
      rows: [['task_moved', { from: 'review', to: 'done', reason: 'merged', repo: 'o/r', pr: 8 }]],
      summary: 'Moved review → done: merged (PR o/r#8)',
    },
    {
      name: 'a merged move journaled without its PR',
      rows: [['task_moved', { from: 'review', to: 'done', reason: 'merged' }]],
      summary: 'Moved review → done: merged',
    },
    {
      name: 'a move without reason or gates',
      rows: [['task_moved', { from: 'review', to: 'dev', gate: [] }]],
      summary: 'Moved review → dev',
    },
    {
      name: 'a shadow move with gates and a course check',
      rows: [
        [
          'task_shadow_moved',
          {
            from: 'review',
            to: 'dev',
            reason: 'gate_broken',
            gate: ['external_comments'],
            courseCheck: true,
          },
        ],
      ],
      summary:
        'Would move review → dev (shadow mode): gate_broken (external_comments), with a course check',
    },
    {
      name: 'a plain shadow move',
      rows: [['task_shadow_moved', { from: 'dev', to: 'review', reason: 'gate_passed' }]],
      summary: 'Would move dev → review (shadow mode): gate_passed',
    },
    {
      name: 'a move of a skipped review',
      rows: [['task_moved', { from: 'agent-review', to: 'done', reason: 'skipped' }]],
      summary: 'Moved agent-review → done: skipped: trivial change',
    },
    {
      name: 'a shadow move of a skipped review',
      rows: [['task_shadow_moved', { from: 'agent-review', to: 'done', reason: 'skipped' }]],
      summary: 'Would move agent-review → done (shadow mode): skipped: trivial change',
    },
    {
      name: 'an accepted review report with a note',
      rows: [
        [
          'review_reported',
          {
            turn: 'T7',
            sha: 'a'.repeat(40),
            verdict: 'request_changes',
            p1: 1,
            p2: 2,
            p3: 0,
            late: false,
            reviewId: 'PRR_1',
            note: 'the retry loses the error',
          },
        ],
      ],
      summary:
        'Review report T7 on aaaaaaa: request_changes, P1 1, P2 2, P3 0, accepted — the retry loses the error',
    },
    {
      name: 'a late review report without a note',
      rows: [
        [
          'review_reported',
          { turn: 'T7', sha: 'a'.repeat(40), verdict: 'skipped', p1: 0, p2: 0, p3: 0, late: true },
        ],
      ],
      summary: 'Review report T7 on aaaaaaa: skipped, P1 0, P2 0, P3 0, late',
    },
    {
      name: 'a take-over of a running round',
      rows: [['review_taken_over', { reason: 'I know this module', turn: 'T7' }]],
      summary: 'Review taken over by the operator, T7 cancelled: I know this module',
    },
    {
      name: 'a take-over with no round',
      rows: [['review_taken_over', { reason: 'mine' }]],
      summary: 'Review taken over by the operator: mine',
    },
    {
      name: 'a round the operator asked for',
      rows: [['review_round_requested', { queued: false }]],
      summary: 'Review round asked for by the operator',
    },
    {
      name: 'a queued round',
      rows: [['review_round_requested', { queued: true, turn: 'T7' }]],
      summary: 'Review round queued by the operator behind T7',
    },
    {
      name: 'a confirmed cancellation',
      rows: [['review_cancel_confirmed', { turn: 'T7' }]],
      summary: 'Reviewer of cancelled turn T7 confirmed stopped',
    },
    {
      name: 'an opened block',
      rows: [['block_opened', { block: 'B1', type: 'needs_input', addressee: 'operator' }]],
      summary: 'Block B1 opened: needs_input for operator',
    },
    {
      name: 'an escalation with a reason',
      rows: [
        [
          'block_escalated',
          { block: 'B1', from: 'orchestrator:dev', to: 'operator', reason: 'timeout' },
        ],
      ],
      summary: 'Block B1 escalated from orchestrator:dev to operator: timeout',
    },
    {
      name: 'an escalation without a reason',
      rows: [['block_escalated', { block: 'B1', from: 'curator', to: 'operator' }]],
      summary: 'Block B1 escalated from curator to operator',
    },
    {
      name: 'an unblock with a reason',
      rows: [['block_unblocked', { block: 'B1', outcome: 'reason', reason: 'not  needed\n' }]],
      summary: 'Block B1 unblocked: reason, not needed',
    },
    {
      name: 'an unblock without a reason',
      rows: [['block_unblocked', { block: 'B1', outcome: 'done' }]],
      summary: 'Block B1 unblocked: done',
    },
    {
      name: 'a forwarded comment',
      rows: [['comment_added', { comment: 'C2', addressee: 'operator', forwardedFrom: 'C1' }]],
      summary: 'Comment C2 for operator, forwarded from C1',
    },
    {
      name: 'a comment',
      rows: [['comment_added', { comment: 'C1', addressee: 'curator' }]],
      summary: 'Comment C1 for curator',
    },
    {
      name: 'a clarification edit',
      rows: [['comment_edited', { comment: 'C1', revision: 2, clarification: true }]],
      summary: 'Comment C1 edited, revision 2, clarification',
    },
    {
      name: 'an edit',
      rows: [['comment_edited', { comment: 'C1', revision: 3, clarification: false }]],
      summary: 'Comment C1 edited, revision 3',
    },
    {
      name: 'a deleted comment',
      rows: [['comment_deleted', { comment: 'C1' }]],
      summary: 'Comment C1 deleted',
    },
    {
      name: 'an acknowledged comment',
      rows: [['comment_acked', { comment: 'C1', revision: 1 }]],
      summary: 'Comment C1 acknowledged',
    },
    {
      name: 'a doorbell ring',
      rows: [['doorbell_rung', { doorbell: 'N1', addressee: 'operator', attempt: 2 }]],
      summary: 'Doorbell rung: N1 for operator, attempt 2',
    },
    {
      name: 'a read doorbell',
      rows: [['doorbell_read', { doorbell: 'N1' }]],
      summary: 'Doorbell read: N1',
    },
    {
      name: 'an undelivered doorbell',
      rows: [['doorbell_undelivered', { doorbell: 'N1', reason: 'attempts exhausted' }]],
      summary: 'Doorbell delivery exhausted: N1, attempts exhausted',
    },
    {
      name: 'first PR facts',
      rows: [['pr_facts_changed', { facts: pr }]],
      summary: 'PR o/r#7: first observed',
    },
    {
      name: 'five named PR changes',
      rows: [
        ['pr_facts_changed', { facts: pr }],
        [
          'pr_facts_changed',
          {
            facts: {
              ...pr,
              title: 'Renamed',
              headBranch: 'other',
              draft: true,
              mergeState: 'dirty',
              reviewThreads: [{ resolved: false }],
            },
          },
        ],
      ],
      summary: 'PR o/r#7: title changed, head branch feature → other, ready → draft +2 more',
    },
    {
      name: 'PR facts whose own-event fields changed',
      rows: [
        ['pr_facts_changed', { facts: pr }],
        [
          'pr_facts_changed',
          {
            facts: {
              ...pr,
              headSha: 'b'.repeat(40),
              checks: [check('lint', 'failure')],
              state: 'merged',
              mergeable: 'conflicting',
              mergedAt: LATER,
              updatedAt: LATER,
              feedbackComplete: true,
              reviewThreads: [{ resolved: true }],
            },
          },
        ],
      ],
      summary: 'PR o/r#7: threads changed, feedback complete',
    },
    {
      name: 'PR facts after the facts of their link',
      rows: [
        [
          'link_added',
          { entity: 'pr', repo: 'o/r', pr: 7, state: 'active', source: 'branch', facts: pr },
        ],
        [
          'pr_facts_changed',
          { facts: { ...pr, reviewRequests: [{ kind: 'user', id: 'rev', asCodeOwner: false }] } },
        ],
      ],
      summary: 'PR o/r#7: review requests 0 → 1',
    },
    {
      name: 'a session end in facts',
      rows: [
        ['session_facts_changed', { facts: session }],
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              lifecycle: 'completed',
              endedAt: LATER,
              endReason: 'complete',
              pr: { repo: 'o/r', number: 7 },
            },
          },
        ],
      ],
      summary:
        'Session worker-1: PR none → o/r#7, lifecycle running → completed, ended (completed)',
    },
    {
      name: 'a rate limit reset in facts',
      rows: [
        ['session_facts_changed', { facts: session }],
        [
          'session_facts_changed',
          { facts: { ...session, health: 'rate_limited', rateLimitResetAt: LATER } },
        ],
      ],
      summary: `Session worker-1: health working → rate_limited, rate limit reset at none → ${formatInstant(LATER, 'UTC')}`,
    },
    {
      name: 'a rate limit reset moved within its minute',
      rows: [
        [
          'session_facts_changed',
          {
            facts: { ...session, health: 'rate_limited', rateLimitResetAt: '2026-11-04T10:15:05Z' },
          },
        ],
        [
          'session_facts_changed',
          {
            facts: { ...session, health: 'rate_limited', rateLimitResetAt: '2026-11-04T10:15:50Z' },
          },
        ],
      ],
      summary: 'Session worker-1: rate limit reset at 2026-11-04 10:15:05 → 2026-11-04 10:15:50',
    },
    {
      name: 'a new session end time with the same end reason',
      rows: [
        [
          'session_facts_changed',
          { facts: { ...session, lifecycle: 'completed', endedAt: AT, endReason: 'complete' } },
        ],
        [
          'session_facts_changed',
          { facts: { ...session, lifecycle: 'completed', endedAt: LATER, endReason: 'complete' } },
        ],
      ],
      summary: `Session worker-1: ended at ${formatInstant(AT, 'UTC')} → ${formatInstant(LATER, 'UTC')}`,
    },
    {
      name: 'ticket facts',
      rows: [
        ['ticket_facts_changed', { facts: ticket }],
        [
          'ticket_facts_changed',
          { facts: { ...ticket, status: 'closed', assignee: 'me', inFilter: false } },
        ],
      ],
      summary: 'Ticket o/r#101: assignee none → me, out of filter',
    },
    {
      name: 'session facts after an unreadable one',
      rows: [
        ['session_facts_changed', { facts: session }],
        ['session_facts_changed', { facts: { ...session, branch: 'b', lifecycle: 42 } }],
        ['session_facts_changed', { facts: { ...session, branch: 'c' } }],
      ],
      summary: 'Session worker-1: branch a → c',
    },
  ])('summarises $name', async ({ rows, summary }) => {
    const events = await history(rows);
    expect(events.at(-1)?.summary).toBe(summary);
  });

  it.each<{ name: string; rows: readonly Row[]; summary: string; times: unknown }>([
    {
      name: 'a turn wait',
      rows: [
        [
          'turn_wait_started',
          { turn: 'T1', reason: 'CI', until: '2026-11-04T10:15:55.000Z', waits: 1 },
        ],
      ],
      summary: 'Turn T1 waits until 2026-11-04 10:15: CI',
      times: { until: '2026-11-04T10:15:55.000Z' },
    },
    {
      name: 'a rate limit reset set in facts',
      rows: [
        ['session_facts_changed', { facts: session }],
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              health: 'rate_limited',
              rateLimitResetAt: '2026-11-04T10:15:55.200Z',
            },
          },
        ],
      ],
      summary:
        'Session worker-1: health working → rate_limited, rate limit reset at none → 2026-11-04 10:15',
      times: {
        before: {},
        after: { rateLimitResetAt: '2026-11-04T10:15:55.200Z' },
      },
    },
    {
      name: 'a rate limit reset moved within its second',
      rows: [
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              health: 'rate_limited',
              rateLimitResetAt: '2026-11-04T10:15:05.100Z',
            },
          },
        ],
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              health: 'rate_limited',
              rateLimitResetAt: '2026-11-04T10:15:05.900Z',
            },
          },
        ],
      ],
      summary:
        'Session worker-1: rate limit reset at 2026-11-04 10:15:05.100 → 2026-11-04 10:15:05.900',
      times: {
        before: { rateLimitResetAt: '2026-11-04T10:15:05.100Z' },
        after: { rateLimitResetAt: '2026-11-04T10:15:05.900Z' },
      },
    },
    {
      name: 'a session end time moved',
      rows: [
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              lifecycle: 'completed',
              endedAt: '2026-11-04T10:14:00.000Z',
              endReason: 'complete',
            },
          },
        ],
        [
          'session_facts_changed',
          {
            facts: {
              ...session,
              lifecycle: 'completed',
              endedAt: '2026-11-04T10:15:59.000Z',
              endReason: 'complete',
            },
          },
        ],
      ],
      summary: 'Session worker-1: ended at 2026-11-04 10:14 → 2026-11-04 10:15',
      times: {
        before: { endedAt: '2026-11-04T10:14:00.000Z' },
        after: { endedAt: '2026-11-04T10:15:59.000Z' },
      },
    },
    {
      name: 'a facts change without a time',
      rows: [
        ['session_facts_changed', { facts: session }],
        ['session_facts_changed', { facts: { ...session, branch: 'b' } }],
      ],
      summary: 'Session worker-1: branch a → b',
      times: undefined,
    },
  ])('keeps the exact stored time behind $name in times', async ({ rows, summary, times }) => {
    const event = (await history(rows)).at(-1);
    expect(event?.summary).toBe(summary);
    expect(event?.times).toEqual(times);
    if (times === undefined) expect(event).not.toHaveProperty('times');
  });

  it('shows an unreadable facts row with its fixed text', async () => {
    const events = await history([
      ['session_facts_changed', { facts: session }],
      ['session_facts_changed', { facts: { ...session, lifecycle: 42 } }],
    ]);
    expect(events.map(({ summary }) => summary)).toEqual([
      'Session worker-1: first observed',
      'Session facts changed',
    ]);
  });

  it('hides facts rows that changed only a heartbeat field', async () => {
    const events = await history([
      ['pr_facts_changed', { facts: pr }],
      ['pr_facts_changed', { facts: { ...pr, updatedAt: LATER } }],
      ['ticket_facts_changed', { facts: ticket }],
      ['ticket_facts_changed', { facts: { ...ticket, updatedAt: LATER } }],
      ['session_facts_changed', { facts: session }],
      ['session_facts_changed', { facts: { ...session, lastActivityAt: LATER } }],
      [
        'session_facts_changed',
        { facts: { ...session, lastActivityAt: LATER, healthSince: LATER } },
      ],
      ['session_facts_changed', { facts: { ...session, lastActivityAt: LATER, branch: 'b' } }],
    ]);
    expect(events.map(({ summary }) => summary)).toEqual([
      'PR o/r#7: first observed',
      'Ticket o/r#101: first observed',
      'Session worker-1: first observed',
      'Session worker-1: branch a → b',
    ]);
  });

  it('names session lifecycle and health in facts rows', async () => {
    const link = { entity: 'session', session: 'worker-1', role: 'worker', source: 'branch' };
    const events = await history([
      ['link_added', { ...link, facts: session }],
      [
        'session_facts_changed',
        { facts: { ...session, lifecycle: 'stopped', healthSince: LATER } },
      ],
      [
        'session_facts_changed',
        { facts: { ...session, lifecycle: 'stopped', health: 'waiting', healthSince: LATER } },
      ],
    ]);
    expect(events.map(({ summary }) => summary)).toEqual([
      'Link added: session worker-1',
      'Session worker-1: lifecycle running → stopped',
      'Session worker-1: health working → waiting',
    ]);
  });

  it('orders history by time, then id', async () => {
    const events = await history([
      ['comment_deleted', { comment: 'C1' }, '2026-11-04T08:00:01Z'],
      ['comment_deleted', { comment: 'C2' }, '2026-11-04T08:00:00.500Z'],
      ['comment_deleted', { comment: 'C3' }, '2026-11-04T08:00:00Z'],
      ['comment_deleted', { comment: 'C4' }, '2026-11-04T08:00:01.000Z'],
    ]);
    expect(events.map(({ summary }) => summary)).toEqual([
      'Comment C3 deleted',
      'Comment C2 deleted',
      'Comment C1 deleted',
      'Comment C4 deleted',
    ]);
  });
});
