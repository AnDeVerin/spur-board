import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configSchema,
  conversationRefSchema,
  messageRefSchema,
  userIdSchema,
  type ActorId,
  type Gateway,
} from '@spur-board/contracts';
import { createFakeGateway } from '@spur-board/gateway-testkit';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createInbound,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  createSender,
  openStore,
  reconcileDueDoorbells,
  tickBoard,
  type Store,
} from '../../src/index.ts';
import { openSystemBlock } from '../../src/app/blocks.ts';
import { reconcileDoorbells } from '../../src/app/doorbells.ts';
import { raiseItem } from '../../src/app/feed.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import type { Trx } from '../../src/app/board-utils.ts';
import { observeGateway, observeSpur } from '../support/observe.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { SLACK_ON } from '../support/config.ts';

/** A ring for a Slack answer as releases before the notification path stored it. */
async function insertLegacyDoorbell(
  trx: Trx,
  input: { key: string; session: string; text: string; at: Date },
): Promise<void> {
  await trx
    .insertInto('outbox')
    .values({
      kind: 'doorbell',
      dedupe_key: input.key,
      payload: JSON.stringify({ session: input.session, text: input.text }),
      state: 'pending',
      next_at: input.at.toISOString(),
      last_error: null,
      external_ref: null,
      parent_outbox_id: null,
      first_attempt_at: null,
    })
    .execute();
}

const KEY = 'o/r#9';
const base = Date.parse('2026-11-04T12:00:00.000Z');
let now = base;
const clock = { now: () => now };
const worker = 'agent:web/worker-1' as const;
const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'web', role: 'worker' }],
    },
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
});
const tracker = 'github-issues:board:o/r';
const github = 'github:board:o/r';
const stores: Store[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  now = base;
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a registered operation');
  return value;
}

function setup() {
  const file = join(mkdtempSync(join(tmpdir(), 'core-archive-')), 'board.db');
  const store = openStore(file);
  stores.push(store);
  const core = createObservationCore({ store, config, clock });
  const registry = createOperationRegistry({ config, clock, completeSince: core.completeSince });
  const fake = createFakeGateway({ profile: 'slack-like' });
  const observed = observeGateway(fake, file);
  const spur = observeSpur(file);
  // While `held` is set, the next gateway delivery waits for it, so a test can act mid-tick.
  let held: { entered: () => void; release: Promise<undefined> } | undefined;
  const gateway: Gateway = {
    ...observed.gateway,
    async deliver(request) {
      const hold = held;
      held = undefined;
      if (hold !== undefined) {
        hold.entered();
        await hold.release;
      }
      return observed.gateway.deliver(request);
    },
  };
  function holdNextDelivery() {
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    held = {
      entered: () => {
        reached.resolve(undefined);
      },
      release: release.promise,
    };
    return {
      reached: reached.promise,
      release: () => {
        release.resolve(undefined);
      },
    };
  }
  const sender = createSender({
    store,
    gateway,
    spur: spur.spur,
    config,
    now: () => new Date(now),
    spaceIntervalMs: 0,
  });
  const raw = createApply({ store, clock, config });
  let keys = 0;
  // Agent mutations need an idempotency key; each call here is a new command.
  const apply: typeof raw = (op, input, actor) => raw(op, input, actor, `k-${String(++keys)}`);
  const query = createQuery({ store, config, clock });
  const ops = {
    ask: required(registry['block.ask']),
    create: required(registry['block.create']),
    answer: required(registry['block.answer']),
    unblock: required(registry['block.unblock']),
    comment: required(registry['comment.add']),
    ack: required(registry['inbox.ack']),
    add: required(registry['task.add']),
    archive: required(registry['task.archive']),
    retry: required(registry['item.retry']),
    close: required(registry['item.close']),
    get: required(registry['task.get']),
    history: required(registry['task.history']),
    status: required(registry['status.get']),
    hold: required(registry['block.hold']),
    inbox: required(registry['inbox.operator']),
  };
  async function poll(source: string, inFilter?: boolean, status = 'open', key = KEY) {
    const at = new Date(now).toISOString();
    const items =
      inFilter === undefined
        ? []
        : [
            {
              kind: 'ticket' as const,
              facts: {
                trackerId: tracker,
                id: 'node-9',
                key,
                title: 'Ticket',
                status,
                assignee: null,
                sprint: null,
                labels: ['board'],
                inFilter,
                url: 'https://github.com/o/r/issues/9',
                updatedAt: at,
              },
            },
          ];
    await core.observe(source, {
      batch: { source, observedAt: at, complete: true, items, entities: [] },
      effectiveComplete: true,
      state: { lastCompleteAt: at, gone: [] },
      outcomes: [],
    });
  }
  /** Runs the daemon's doorbell job once, as it runs before a tick. */
  const ring = () => reconcileDueDoorbells(store, config, new Date(now));
  async function drain() {
    for (let i = 0; i < 20; i += 1) {
      await ring();
      await sender.tick();
      const pending = await store.db
        .selectFrom('outbox')
        .select('id')
        .where('state', 'in', ['pending', 'post_failed'])
        .execute();
      if (pending.length === 0) return;
    }
    throw new Error('Outbox did not drain');
  }
  return {
    store,
    core,
    fake,
    observed,
    spur,
    sender,
    apply,
    query,
    ops,
    poll,
    ring,
    drain,
    holdNextDelivery,
  };
}

type Ctx = ReturnType<typeof setup>;

/** Q1 delivered with a thread, Q2 with its open still pending, and an operator external block. */
async function openBlocks(ctx: Ctx) {
  const q1 = (await ctx.apply(ctx.ops.ask, { task: KEY, text: 'First question?' }, worker)).block
    .id;
  await ctx.drain();
  const q2 = (await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Second question?' }, worker)).block
    .id;
  const external = (
    await ctx.apply(
      ctx.ops.create,
      { task: KEY, type: 'external', reason: 'Waits for the vendor.' },
      'operator',
    )
  ).block.id;
  return { q1, q2, external };
}

async function outboxFor(store: Store, kind: string, blockId: string) {
  const rows = await store.db
    .selectFrom('outbox')
    .select(['id', 'kind', 'state', 'last_error', 'payload'])
    .where('kind', '=', kind)
    .execute();
  return rows.filter(
    (row) => (JSON.parse(row.payload) as { blockId?: number }).blockId === Number(blockId.slice(1)),
  );
}

async function events(store: Store, kind: string) {
  const rows = await store.db
    .selectFrom('event')
    .select(['actor', 'payload'])
    .where('kind', '=', kind)
    .orderBy('id')
    .execute();
  return rows.map((row) => ({ actor: row.actor, payload: JSON.parse(row.payload) as unknown }));
}

async function liveWorker(store: Store) {
  await store.transaction((trx) =>
    trx
      .insertInto('session_snapshot')
      .values({
        ...sampleRows.session_snapshot,
        id: 'worker-1',
        spur_project: 'web',
        state: 'waiting',
        ended_at: null,
        end_reason: null,
      })
      .execute(),
  );
}

describe('task archive', () => {
  it.each(['manual', 'out_of_filter'] as const)(
    '%s archive clears blocks, closes the delivered thread and cancels the undelivered open',
    async (path) => {
      const ctx = setup();
      await ctx.poll(tracker, true);
      const { q1, q2, external } = await openBlocks(ctx);
      expect(ctx.fake.platform.conversations()).toHaveLength(1);
      const actor: ActorId = path === 'manual' ? 'operator' : 'system';
      if (path === 'manual') {
        await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
      } else {
        for (const source of [tracker, 'spur', github, tracker]) {
          now += 1_000;
          await ctx.poll(source);
        }
      }
      expect(
        await ctx.store.db
          .selectFrom('task')
          .select(['membership', 'archive_reason'])
          .executeTakeFirstOrThrow(),
      ).toEqual({ membership: 'archived', archive_reason: path });
      const sent = ctx.observed.requests.length;
      await ctx.drain();

      const blocks = await ctx.store.db
        .selectFrom('block')
        .select(['id', 'state', 'outcome', 'outcome_reason', 'unblocked_by'])
        .orderBy('id')
        .execute();
      expect(blocks).toEqual(
        [q1, q2, external].map((id) => ({
          id: Number(id.slice(1)),
          state: 'unblocked',
          outcome: 'archived',
          outcome_reason: null,
          unblocked_by: actor,
        })),
      );
      expect(ctx.fake.platform.conversations()).toMatchObject([{ done: true }]);
      const after = ctx.observed.requests.slice(sent);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ target: { kind: 'close' } });
      expect(JSON.stringify(after[0])).toContain(`resolved: task archived (${actor})`);
      expect(JSON.stringify(ctx.observed.requests)).not.toContain('Second question?');
      for (const kind of ['conversation.open', 'conversation.close']) {
        expect(await outboxFor(ctx.store, kind, q2)).toMatchObject([
          { state: 'dead', last_error: 'superseded' },
        ]);
      }
      expect(await events(ctx.store, 'task_archived')).toEqual([
        { actor, payload: { reason: path } },
      ]);
      expect(await events(ctx.store, 'block_unblocked')).toEqual(
        [q1, q2, external].map((id) => ({ actor, payload: { block: id, outcome: 'archived' } })),
      );
      expect(ctx.observed.violations).toEqual([]);
    },
  );

  it('archive cancels pending doorbells', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
    await ctx.store.transaction((trx) => reconcileDoorbells(trx, new Date(now), config));
    const notification = await ctx.store.db
      .selectFrom('notification')
      .select(['id', 'last_outbox_id'])
      .where('kind', '=', 'answer')
      .executeTakeFirstOrThrow();
    expect(notification.last_outbox_id).not.toBeNull();

    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    await ctx.sender.tick();
    now += 24 * 60 * 60 * 1_000;
    await ctx.sender.tick();

    const rings = await ctx.store.db
      .selectFrom('outbox')
      .select(['id', 'state', 'last_error'])
      .where('kind', '=', 'doorbell')
      .execute();
    expect(rings).toEqual([
      { id: notification.last_outbox_id, state: 'dead', last_error: 'superseded' },
    ]);
    expect(ctx.spur.sends).toEqual([]);
  });

  it.each(['answer', 'inbound'] as const)(
    'drops a claimed %s ring when the task is archived before its send starts',
    async (kind) => {
      const ctx = setup();
      await ctx.poll(tracker, true);
      await liveWorker(ctx.store);
      const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
      if (kind === 'answer') {
        await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
      } else {
        const comment = await ctx.apply(ctx.ops.comment, { task: KEY, text: 'Note.' }, worker);
        await ctx.store.transaction((trx) =>
          insertLegacyDoorbell(trx, {
            key: `doorbell:comment:${comment.comment.id.slice(1)}:revision:1`,
            session: 'worker-1',
            text: 'New reply',
            at: new Date(now),
          }),
        );
      }
      await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Still open?' }, worker);
      // Gateway lanes go before doorbells, so the ring is claimed while the open is held.
      const hold = ctx.holdNextDelivery();
      await ctx.ring();
      const tick = ctx.sender.tick();
      await hold.reached;
      const claimed = await ctx.store.db
        .selectFrom('outbox')
        .select(['state', 'attempt_started'])
        .where('kind', '=', 'doorbell')
        .executeTakeFirstOrThrow();
      expect(claimed).toEqual({ state: 'in_flight', attempt_started: 0 });
      await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
      hold.release();
      await tick;

      expect(ctx.spur.sends).toEqual([]);
      expect(
        await ctx.store.db
          .selectFrom('outbox')
          .select('state')
          .where('kind', '=', 'doorbell')
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: 'dead' });
    },
  );

  /** An answer or inbound ring of the task, written as a send that may have reached Spur. */
  async function uncertainRing(
    ctx: Ctx,
    kind: 'answer' | 'inbound',
    state: 'pending' | 'in_flight',
  ): Promise<void> {
    await ctx.poll(tracker, true);
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    if (kind === 'answer') {
      await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
      await ctx.store.transaction((trx) => reconcileDoorbells(trx, new Date(now), config));
    } else {
      const comment = await ctx.apply(ctx.ops.comment, { task: KEY, text: 'Note.' }, worker);
      await ctx.store.transaction((trx) =>
        insertLegacyDoorbell(trx, {
          key: `doorbell:comment:${comment.comment.id.slice(1)}:revision:1`,
          session: 'worker-1',
          text: 'New reply',
          at: new Date(now),
        }),
      );
    }
    await ctx.store.transaction((trx) =>
      trx
        .updateTable('outbox')
        .set(
          state === 'pending'
            ? { state, attempts: 1, uncertain: 1 }
            : { state, attempts: 1, attempt_started: 1 },
        )
        .where('kind', '=', 'doorbell')
        .execute(),
    );
  }

  function ringRow(ctx: Ctx) {
    return ctx.store.db
      .selectFrom('outbox')
      .select(['state', 'last_error'])
      .where('kind', '=', 'doorbell')
      .executeTakeFirstOrThrow();
  }

  it.each(['answer', 'inbound'] as const)('cancels a pending uncertain %s ring', async (kind) => {
    const ctx = setup();
    await uncertainRing(ctx, kind, 'pending');
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    expect(await ringRow(ctx)).toEqual({ state: 'dead', last_error: 'superseded' });
    await ctx.sender.tick();
    expect(ctx.spur.sends).toEqual([]);
  });

  it.each(['answer', 'inbound'] as const)(
    'cancels an uncertain %s ring of an archived task',
    async (kind) => {
      const ctx = setup();
      // A send that started before a crash: it may have reached Spur.
      await uncertainRing(ctx, kind, 'in_flight');
      await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
      await ctx.sender.recover();
      await ctx.sender.tick();

      expect(ctx.spur.sends).toEqual([]);
      expect(await ringRow(ctx)).toEqual({ state: 'dead', last_error: 'superseded' });
    },
  );

  it('rings a cancelled answer again after task.add', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
    await ctx.store.transaction((trx) => reconcileDoorbells(trx, new Date(now), config));
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    await ctx.ring();
    await ctx.sender.tick();
    now += 1_000;
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    await ctx.ring();
    await ctx.sender.tick();

    expect(ctx.spur.sends).toEqual([['worker-1', expect.stringContaining('check board inbox')]]);
    expect(
      await ctx.store.db
        .selectFrom('notification')
        .select(['rings', 'exhausted_at'])
        .where('kind', '=', 'answer')
        .executeTakeFirstOrThrow(),
    ).toEqual({ rings: 1, exhausted_at: null });
  });

  it('cancels an unsent inbound doorbell for a task comment', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    const comment = await ctx.apply(ctx.ops.comment, { task: KEY, text: 'Note.' }, worker);
    const key = `doorbell:comment:${comment.comment.id.slice(1)}:revision:1`;
    await ctx.store.transaction((trx) =>
      insertLegacyDoorbell(trx, {
        key,
        session: 'worker-1',
        text: 'New reply',
        at: new Date(now),
      }),
    );
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    await ctx.sender.tick();

    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select(['state', 'last_error'])
        .where('dedupe_key', '=', key)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: 'dead', last_error: 'superseded' });
    expect(ctx.spur.sends).toEqual([]);
  });

  it('starts no new ring for an archived task', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
    await ctx.drain();
    expect(ctx.spur.sends).toHaveLength(1);

    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    now += 24 * 60 * 60 * 1_000;
    await ctx.ring();
    await ctx.sender.tick();
    await ctx.ring();
    await ctx.sender.tick();

    expect(ctx.spur.sends).toHaveLength(1);
    expect(
      await ctx.store.db.selectFrom('outbox').select('id').where('kind', '=', 'doorbell').execute(),
    ).toHaveLength(1);
  });

  it('archive clears the feed items of the task before their lines are sent', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    const { q2 } = await openBlocks(ctx);
    await tickBoard({ store: ctx.store, config, clock, completeSince: ctx.core.completeSince });
    const item = await ctx.store.db
      .selectFrom('operator_item')
      .select(['id', 'kind', 'block_id', 'line_outbox_id', 'text'])
      .where('item_key', '=', `operator-block:${q2.slice(1)}`)
      .executeTakeFirstOrThrow();
    expect(item).toMatchObject({ kind: 'board_observation', block_id: null });
    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select('state')
        .where('id', '=', item.line_outbox_id ?? -1)
        .executeTakeFirst(),
    ).toEqual({ state: 'pending' });

    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    await ctx.drain();

    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select('cleared_at')
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ cleared_at: new Date(now).toISOString() });
    const lines = await ctx.store.db
      .selectFrom('outbox')
      .select(['kind', 'state', 'last_error'])
      .where((eb) =>
        eb.or([
          eb('id', '=', item.line_outbox_id ?? -1),
          eb('parent_outbox_id', '=', item.line_outbox_id ?? -1),
        ]),
      )
      .orderBy('id')
      .execute();
    expect(lines).toEqual([
      { kind: 'feed.line', state: 'dead', last_error: 'superseded' },
      { kind: 'feed.line.edit', state: 'dead', last_error: 'superseded' },
    ]);
    expect(JSON.stringify(ctx.fake.platform.messages())).not.toContain(item.text);
  });

  it('only task.add, inbox.ack and item.close pass on an archived task', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    const answered = await ctx.apply(
      ctx.ops.answer,
      { block: asked.block.id, text: 'Use v2.' },
      'operator',
    );
    const external = await ctx.apply(
      ctx.ops.create,
      { task: KEY, type: 'external', reason: 'Waits for the vendor.' },
      'operator',
    );
    const failure = await scanTransaction(ctx.store, config, (trx) =>
      raiseItem(trx, {
        itemKey: 'inbound:failure:archive',
        kind: 'inbound_failure',
        text: 'An inbound reply failed',
        url: 'https://github.com/o/r/issues/9',
        taskId: 1,
        blockId: null,
        at: new Date(now),
      }),
    );
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    await expect(ctx.apply(ctx.ops.archive, { task: KEY }, 'operator')).rejects.toMatchObject({
      code: 'task_archived',
    });

    await expect(
      ctx.apply(ctx.ops.ask, { task: KEY, text: 'Another?' }, worker),
    ).rejects.toMatchObject({ code: 'task_archived' });
    await expect(
      ctx.apply(ctx.ops.comment, { task: KEY, text: 'Note.' }, worker),
    ).rejects.toMatchObject({ code: 'task_archived' });
    await expect(
      ctx.apply(
        ctx.ops.unblock,
        { mode: 'reason', block: external.block.id, reason: 'Vendor replied.' },
        'operator',
      ),
    ).rejects.toMatchObject({ code: 'task_archived' });
    await expect(
      ctx.apply(ctx.ops.retry, { item: `I${String(failure.id)}` }, 'operator'),
    ).rejects.toMatchObject({ code: 'task_archived' });

    await expect(
      ctx.apply(
        ctx.ops.ack,
        { entries: [{ id: answered.comment.id, revision: answered.comment.revision }] },
        worker,
      ),
    ).resolves.toMatchObject({ acked: [answered.comment.id] });
    await expect(
      ctx.apply(ctx.ops.close, { item: `I${String(failure.id)}` }, 'operator'),
    ).resolves.toBeDefined();
    await expect(ctx.apply(ctx.ops.add, { task: KEY }, 'operator')).resolves.toMatchObject({
      task: { membership: 'active' },
    });
  });

  it('refuses to retry a failed delivery of an archived task and still closes it', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    const open = await ctx.store.db
      .selectFrom('outbox')
      .select('id')
      .where('kind', '=', 'conversation.open')
      .executeTakeFirstOrThrow();
    await ctx.store.transaction((trx) =>
      trx.updateTable('outbox').set({ state: 'post_failed' }).where('id', '=', open.id).execute(),
    );
    await tickBoard({ store: ctx.store, config, clock, completeSince: ctx.core.completeSince });
    const item = await ctx.store.db
      .selectFrom('operator_item')
      .select(['id', 'task_id'])
      .where('item_key', '=', `delivery:${String(open.id)}`)
      .executeTakeFirstOrThrow();
    expect(item.task_id).toBeNull();
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');

    await expect(
      ctx.apply(ctx.ops.retry, { item: `I${String(item.id)}` }, 'operator'),
    ).rejects.toMatchObject({ code: 'task_archived' });
    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select('state')
        .where('id', '=', open.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: 'post_failed' });
    await expect(
      ctx.apply(ctx.ops.close, { item: `I${String(item.id)}` }, 'operator'),
    ).resolves.toBeDefined();
  });

  it('task.add brings an archived task back without reopening its blocks', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await openBlocks(ctx);
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    const opens = (
      await ctx.store.db
        .selectFrom('outbox')
        .select('id')
        .where('kind', '=', 'conversation.open')
        .execute()
    ).length;
    now += 1_000;
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    expect(
      await ctx.store.db
        .selectFrom('task')
        .select(['membership', 'archive_reason', 'manual_include', 'manual_exclude'])
        .executeTakeFirstOrThrow(),
    ).toEqual({ membership: 'active', archive_reason: null, manual_include: 1, manual_exclude: 0 });
    const blocks = await ctx.store.db.selectFrom('block').select(['state', 'outcome']).execute();
    expect(blocks).toHaveLength(3);
    expect(blocks.every((b) => b.state === 'unblocked' && b.outcome === 'archived')).toBe(true);
    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select('id')
        .where('kind', '=', 'conversation.open')
        .execute(),
    ).toHaveLength(opens);
  });

  it('keeps an archived task readable and hides it from status', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await openBlocks(ctx);
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    const task = await ctx.query(ctx.ops.get, { task: KEY }, 'operator');
    expect(task.task.membership).toBe('archived');
    expect(task.blocks).toHaveLength(3);
    const history = await ctx.query(ctx.ops.history, { task: KEY }, 'operator');
    expect(history.events.map((event) => event.kind)).toContain('task_archived');
    const status = await ctx.query(ctx.ops.status, {}, 'operator');
    expect(status.tasks.map((entry) => entry.key)).not.toContain(KEY);
  });

  it('moves the open work of a merged pending key to the surviving task', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true, 'open', 'o/r#8');
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    await ctx.drain();
    expect(ctx.fake.platform.conversations()).toHaveLength(1);
    now += 1_000;
    await ctx.poll(tracker, true, 'open', KEY);

    const tasks = await ctx.store.db
      .selectFrom('task')
      .select(['id', 'key', 'membership', 'tracker_id'])
      .orderBy('id')
      .execute();
    expect(tasks).toEqual([
      { id: 1, key: KEY, membership: 'active', tracker_id: 'node-9' },
      { id: 2, key: 'o/r#8', membership: 'archived', tracker_id: null },
    ]);
    for (const table of [
      'block',
      'comment',
      'conversation',
      'notification',
      'operator_item',
    ] as const) {
      const rows = await ctx.store.db.selectFrom(table).select('task_id').execute();
      expect(rows.map((row) => row.task_id)).toEqual(rows.map(() => 1));
    }
    const view = await ctx.query(ctx.ops.get, { task: KEY }, 'operator');
    expect(view.blocks.map(({ id, state }) => [id, state])).toEqual([[asked.block.id, 'open']]);

    await ctx.apply(ctx.ops.answer, { block: asked.block.id, text: 'Use v2.' }, 'operator');
    await ctx.drain();
    expect(ctx.spur.sends).toEqual([['worker-1', expect.stringContaining('check board inbox')]]);
    expect(
      ctx.fake.platform
        .conversations()
        .filter((conversation) => conversation.marker?.startsWith('conversation.open:') === true),
    ).toMatchObject([{ done: true }]);
  });

  it('moves the hold reminder of a merged pending key to the surviving task', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true, 'open', 'o/r#8');
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    const { block } = await ctx.apply(
      ctx.ops.hold,
      { task: KEY, reason: 'waiting for the vendor' },
      'operator',
    );
    const key = `hold:${block.id.slice(1)}`;
    const active = () =>
      ctx.store.db
        .selectFrom('operator_item')
        .select(['id', 'task_id'])
        .where('item_key', '=', key)
        .where('cleared_at', 'is', null)
        .execute();
    now += 86_400_000;
    await tickBoard({ store: ctx.store, config, clock, completeSince: ctx.core.completeSince });
    const raised = await active();
    expect(raised).toMatchObject([{ task_id: 2 }]);
    const id = raised[0]?.id ?? 0;

    now += 1_000;
    await ctx.poll(tracker, true, 'open', KEY);
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select(['task_id', 'state'])
        .where('id', '=', Number(block.id.slice(1)))
        .executeTakeFirstOrThrow(),
    ).toEqual({ task_id: 1, state: 'open' });
    expect(await active()).toEqual([{ id, task_id: 1 }]);
    const status = await ctx.query(ctx.ops.status, {}, 'operator');
    expect(status.items).toContainEqual(expect.objectContaining({ key, task: KEY }));
    const inbox = await ctx.query(ctx.ops.inbox, {}, 'operator');
    expect(inbox.items.map((item) => item.id)).toContain(`I${String(id)}`);
    const lines = await ctx.store.db
      .selectFrom('outbox')
      .select(sql<number>`json_extract(payload, '$.taskId')`.as('taskId'))
      .where('kind', '=', 'feed.line')
      .where(sql<string>`json_extract(payload, '$.itemKey')`, '=', key)
      .where('state', 'not in', ['done', 'dead'])
      .execute();
    expect(lines).toEqual([{ taskId: 1 }]);
  });

  it('reminds each of the two open holds a merge leaves on the surviving task', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true, 'open', 'o/r#8');
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    const older = await ctx.apply(
      ctx.ops.hold,
      { task: KEY, reason: 'waiting for the vendor' },
      'operator',
    );
    now += 43_200_000;
    const newer = await ctx.apply(
      ctx.ops.hold,
      { task: 'o/r#8', reason: 'waiting for legal' },
      'operator',
    );
    now += 1_000;
    await ctx.poll(tracker, true, 'open', KEY);
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select(['id', 'task_id'])
        .where('type', '=', 'hold')
        .where('state', '=', 'open')
        .orderBy('id')
        .execute(),
    ).toEqual([
      { id: Number(older.block.id.slice(1)), task_id: 1 },
      { id: Number(newer.block.id.slice(1)), task_id: 1 },
    ]);
    const active = () =>
      ctx.store.db
        .selectFrom('operator_item')
        .select(['item_key', 'task_id'])
        .where('item_key', 'like', 'hold:%')
        .where('cleared_at', 'is', null)
        .orderBy('item_key')
        .execute();
    const tick = () =>
      tickBoard({ store: ctx.store, config, clock, completeSince: ctx.core.completeSince });

    now += 43_200_000;
    await tick();
    expect(await active()).toEqual([{ item_key: `hold:${older.block.id.slice(1)}`, task_id: 1 }]);

    now += 43_200_000;
    await tick();
    expect(await active()).toEqual(
      [older, newer]
        .map(({ block }) => ({ item_key: `hold:${block.id.slice(1)}`, task_id: 1 }))
        .sort((a, b) => a.item_key.localeCompare(b.item_key)),
    );
  });

  it('registers a thread on the surviving task when the merge lands mid-delivery', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true, 'open', 'o/r#8');
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    const hold = ctx.holdNextDelivery();
    const tick = ctx.sender.tick();
    await hold.reached;
    now += 1_000;
    await ctx.poll(tracker, true, 'open', KEY);
    hold.release();
    await tick;

    expect(
      await ctx.store.db.selectFrom('conversation').select(['task_id', 'purpose']).execute(),
    ).toEqual([{ task_id: 1, purpose: 'block' }]);
  });

  it('registers a later thread of a delivered open on the surviving task after a merge', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true, 'open', 'o/r#8');
    await ctx.apply(ctx.ops.add, { task: KEY }, 'operator');
    await liveWorker(ctx.store);
    const asked = await ctx.apply(ctx.ops.ask, { task: KEY, text: 'Which version?' }, worker);
    await ctx.drain();
    const open = await ctx.store.db
      .selectFrom('outbox')
      .select(['dedupe_key', sql<number>`json_extract(payload, '$.taskId')`.as('taskId')])
      .where('kind', '=', 'conversation.open')
      .executeTakeFirstOrThrow();
    now += 1_000;
    await ctx.poll(tracker, true, 'open', KEY);
    // The delivered row keeps the archived task: a merge rewrites only open outbox rows.
    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select(sql<number>`json_extract(payload, '$.taskId')`.as('taskId'))
        .where('dedupe_key', '=', open.dedupe_key)
        .executeTakeFirstOrThrow(),
    ).toEqual({ taskId: 2 });

    const inbound = createInbound({
      store: ctx.store,
      gateway: ctx.observed.gateway,
      config,
      clock,
    });
    await inbound.sink({
      kind: 'message',
      dedupeKey: 'late-reply',
      conversation: conversationRefSchema.parse('thread-late'),
      message: messageRefSchema.parse('late-reply-1'),
      rootMessage: messageRefSchema.parse('late-root'),
      sourceUrl: 'https://example.test/thread/late',
      author: userIdSchema.parse('operator'),
      text: 'Use v2.',
      at: new Date(now).toISOString(),
      originKey: open.dedupe_key,
    });

    const conversations = await ctx.store.db
      .selectFrom('conversation')
      .select(['ref', 'task_id', 'block_id'])
      .orderBy('ref')
      .execute();
    expect(conversations.map((row) => row.task_id)).toEqual(conversations.map(() => 1));
    expect(conversations).toContainEqual({
      ref: 'thread-late',
      task_id: 1,
      block_id: Number(asked.block.id.slice(1)),
    });
  });

  it('archive withdraws an open column notice', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    const at = new Date(now).toISOString();
    const notice = await ctx.store.transaction(async (trx) => {
      const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
      const comment = await trx
        .insertInto('comment')
        .values({
          task_id: task.id,
          block_id: null,
          author: 'system',
          text: `Ready to start: ${KEY} entered ready-for-dev.`,
          revision: 1,
          conversation_ref: null,
          message_ref: null,
          acked_revision: null,
          created_at: at,
          delivery_state: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return trx
        .insertInto('notification')
        .values({
          source_key: `notice:${String(task.id)}:${task.column}:${String(task.column_epoch)}`,
          kind: 'notice',
          task_id: task.id,
          block_id: null,
          turn_id: null,
          comment_id: comment.id,
          revision: 1,
          role: 'curator',
          author_session: null,
          recipient_session: null,
          next_at: at,
          last_outbox_id: null,
          acked_at: null,
          exhausted_at: null,
          created_at: at,
        })
        .returning(['id', 'comment_id'])
        .executeTakeFirstOrThrow();
    });

    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');

    const row = await ctx.store.db
      .selectFrom('notification')
      .select('acked_at')
      .where('id', '=', notice.id)
      .executeTakeFirstOrThrow();
    expect(row.acked_at).not.toBeNull();
    const comment = await ctx.store.db
      .selectFrom('comment')
      .select(['revision', 'acked_revision'])
      .where('id', '=', Number(notice.comment_id))
      .executeTakeFirstOrThrow();
    expect(comment).toEqual({ revision: 1, acked_revision: 1 });
  });

  it('Done archive clears open blocks', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    await ctx.poll(tracker, true, 'closed');
    const external = await ctx.apply(
      ctx.ops.create,
      { task: KEY, type: 'external', reason: 'Waits for the vendor.' },
      'operator',
    );
    now += 1_000;
    await ctx.poll(github);
    now = Date.parse('2026-11-07T00:00:00.000Z');
    await tickBoard({ store: ctx.store, config, clock, completeSince: ctx.core.completeSince });
    expect(
      await ctx.store.db
        .selectFrom('task')
        .select(['membership', 'archive_reason', 'archive_slot_at'])
        .executeTakeFirstOrThrow(),
    ).toEqual({
      membership: 'archived',
      archive_reason: 'done',
      archive_slot_at: '2026-11-07T00:00:00.000Z',
    });
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select(['state', 'outcome', 'unblocked_by'])
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: 'unblocked', outcome: 'archived', unblocked_by: 'system' });
    expect(await events(ctx.store, 'task_archived')).toEqual([
      { actor: 'system', payload: { reason: 'done' } },
    ]);
    expect(await events(ctx.store, 'block_unblocked')).toEqual([
      { actor: 'system', payload: { block: external.block.id, outcome: 'archived' } },
    ]);
  });
});

describe('anomaly block', () => {
  it('archive closes an anomaly block as archived without a dismissal', async () => {
    const ctx = setup();
    await ctx.poll(tracker, true);
    const ledger = await scanTransaction(ctx.store, config, async (trx) => {
      const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
      const at = new Date(now).toISOString();
      const block = await openSystemBlock(trx, { task, reason: 'PR closed', at, config });
      return raiseItem(trx, {
        itemKey: `pr-closed:${String(task.id)}`,
        kind: 'anomaly',
        text: `${KEY}: PR closed`,
        url: 'https://github.com/o/r/issues/9',
        taskId: task.id,
        blockId: block.id,
        at: new Date(now),
        fingerprint: 'closed-pr',
      });
    });
    now += 1_000;
    await ctx.apply(ctx.ops.archive, { task: KEY }, 'operator');
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select(['id', 'state', 'outcome', 'unblocked_by'])
        .execute(),
    ).toEqual([
      { id: ledger.block_id, state: 'unblocked', outcome: 'archived', unblocked_by: 'operator' },
    ]);
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select('cleared_at')
        .where('id', '=', ledger.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ cleared_at: new Date(now).toISOString() });
    expect(await ctx.store.db.selectFrom('dismissal').selectAll().execute()).toEqual([]);
  });
});
