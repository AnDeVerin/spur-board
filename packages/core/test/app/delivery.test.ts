import { scanTransaction } from '../../src/app/secrets.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCK_TYPES,
  MEMBERSHIPS,
  configSchema,
  conversationRefSchema,
  userIdSchema,
  type ActorId,
  type AddresseeRole,
  type Config,
  type DeliverRequest,
  type FlowId,
  type Gateway,
  type Persona,
} from '@spur-board/contracts';
import { createFakeGateway, type FakeGateway, type FakeProfile } from '@spur-board/gateway-testkit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSender,
  createInbound,
  enqueueConversationClose,
  enqueueConversationOpen,
  enqueueConversationReply,
  enqueueDoorbell,
  openStore,
  type OutboxKind,
  type Sender,
  type Store,
} from '../../src/index.ts';
import type { Trx } from '../../src/app/board-utils.ts';
import { insertConversation } from '../../src/app/conversations.ts';
import { clearItem, raiseItem } from '../../src/app/feed.ts';
import {
  enqueueBoardFeedLine,
  enqueueConversationNotice,
  enqueueCuratorAnswerLine,
  enqueueFeedEdit,
  enqueueTokenCard,
  renderBody,
} from '../../src/app/outbox.ts';
import {
  HEALTH_PROBE_MS,
  retryTransport,
  SessionSourceAuthError,
  SpurRejectedError,
} from '../../src/app/sender.ts';
import { getStatus } from '../../src/app/status.ts';
import {
  observeGateway,
  observeSpur,
  type ObservedGateway,
  type ObservedSpur,
} from '../support/observe.ts';
import { SLACK_ON, reviewsConfig, slackOffConfig, testConfig } from '../support/config.ts';

const PERSONA: Persona = { name: 'worker', role: 'worker' };

const stores: Store[] = [];
const registered: { violations: string[] }[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const observed of registered.splice(0)) expect(observed.violations).toEqual([]);
});

interface Ctx {
  store: Store;
  file: string;
  fake: FakeGateway;
  observed: ObservedGateway;
  spur: ObservedSpur;
  sender: Sender;
}

function setup(
  profile: FakeProfile = 'slack-like',
  spaceIntervalMs?: number,
  config: Config = testConfig,
): Ctx {
  const file = join(mkdtempSync(join(tmpdir(), 'core-delivery-')), 'board.db');
  const store = openStore(file);
  stores.push(store);
  const fake = createFakeGateway({ profile });
  const observed = observeGateway(fake, file);
  const spur = observeSpur(file);
  registered.push(observed, spur);
  const sender = createSender({
    store,
    config,
    gateway: observed.gateway,
    spur: spur.spur,
    now: () => fake.platform.now(),
    ...(spaceIntervalMs === undefined ? {} : { spaceIntervalMs }),
  });
  return { store, file, fake, observed, spur, sender };
}

let taskCount = 0;

interface Seed {
  taskId: number;
  key: string;
  blockId: number;
  commentId: number;
}

async function seedBlock(
  ctx: Ctx,
  block: { author?: ActorId; addressee?: AddresseeRole; flow?: FlowId } = {},
): Promise<Seed> {
  taskCount += 1;
  const key = `o/r#${String(100 + taskCount)}`;
  const at = ctx.fake.platform.now().toISOString();
  return scanTransaction(ctx.store, testConfig, async (trx) => {
    const task = await trx
      .insertInto('task')
      .values({
        project: 'proj',
        tracker_kind: 'github-issues',
        tracker_id: String(100 + taskCount),
        key,
        membership: MEMBERSHIPS[0],
        archive_reason: null,
        column: 'todo',
        shadow_column: null,
        created_at: at,
        ...(block.flow === undefined ? {} : { flow: block.flow }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const row = await trx
      .insertInto('block')
      .values({
        task_id: task.id,
        type: BLOCK_TYPES[0],
        reason: 'needs a decision',
        author: block.author ?? 'agent:proj/sess-2',
        addressee_role: block.addressee ?? 'operator',
        target_column: null,
        state: 'open',
        outcome: null,
        outcome_reason: null,
        repeat_of: null,
        unblocked_by: null,
        unblocked_at: null,
        created_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const commentId = await insertComment(trx, task.id, row.id, 'which way?', at);
    return { taskId: task.id, key, blockId: row.id, commentId };
  });
}

async function insertComment(
  trx: Parameters<Parameters<Store['transaction']>[0]>[0],
  taskId: number,
  blockId: number,
  text: string,
  at: string,
): Promise<number> {
  const row = await trx
    .insertInto('comment')
    .values({
      task_id: taskId,
      block_id: blockId,
      author: 'agent:proj/sess-2',
      text,
      conversation_ref: null,
      message_ref: null,
      acked_revision: null,
      created_at: at,
      delivery_state: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function addComment(ctx: Ctx, seed: Seed, text: string): Promise<number> {
  const at = ctx.fake.platform.now().toISOString();
  return scanTransaction(ctx.store, testConfig, (trx) =>
    insertComment(trx, seed.taskId, seed.blockId, text, at),
  );
}

async function enqueueOpen(ctx: Ctx, seed: Seed, config: Config = testConfig): Promise<number> {
  const id = await scanTransaction(ctx.store, config, (trx) =>
    enqueueConversationOpen(trx, {
      blockId: seed.blockId,
      commentId: seed.commentId,
      persona: PERSONA,
      at: ctx.fake.platform.now(),
    }),
  );
  if (id === null) throw new Error('no open row');
  return id;
}

async function enqueueReply(
  ctx: Ctx,
  commentId: number,
  config: Config = testConfig,
): Promise<number> {
  const id = await scanTransaction(ctx.store, config, (trx) =>
    enqueueConversationReply(trx, { commentId, persona: PERSONA, at: ctx.fake.platform.now() }),
  );
  if (id === null) throw new Error('no reply row');
  return id;
}

/** Rows whose producers belong to #36 and #37, written directly. */
async function insertRow(
  ctx: Ctx,
  kind: OutboxKind,
  dedupeKey: string,
  payload: unknown,
  parent: number | null = null,
): Promise<number> {
  const row = await scanTransaction(ctx.store, testConfig, (trx) =>
    trx
      .insertInto('outbox')
      .values({
        kind,
        dedupe_key: dedupeKey,
        payload: JSON.stringify(payload),
        state: 'pending',
        next_at: ctx.fake.platform.now().toISOString(),
        last_error: null,
        external_ref: null,
        parent_outbox_id: parent,
        first_attempt_at: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return row.id;
}

function closeRow(ctx: Ctx, seed: Seed, parent: number, text = 'resolved'): Promise<number> {
  return insertRow(
    ctx,
    'conversation.close',
    `conversation.close:block:${String(seed.blockId)}`,
    {
      key: seed.key,
      text,
      persona: PERSONA,
      taskId: seed.taskId,
      blockId: seed.blockId,
      commentId: null,
    },
    parent,
  );
}

function feedLine(ctx: Ctx, key: string, item: string): Promise<number> {
  return insertRow(ctx, 'feed.line', `feed.line:${item}`, {
    key,
    title: `${key} line`,
    text: 'needs you',
    persona: PERSONA,
    itemKey: item,
  });
}

function feedEdit(ctx: Ctx, key: string, item: string, parent: number): Promise<number> {
  return insertRow(
    ctx,
    'feed.line.edit',
    `feed.line.edit:${item}`,
    { key, text: 'cleared', persona: PERSONA, itemKey: item },
    parent,
  );
}

async function outboxRow(ctx: Ctx, id: number) {
  return ctx.store.db
    .selectFrom('outbox')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function commentRow(ctx: Ctx, id: number) {
  return ctx.store.db
    .selectFrom('comment')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

function externalConversation(row: { external_ref: string | null }): unknown {
  return (JSON.parse(row.external_ref ?? 'null') as { conversation?: unknown } | null)
    ?.conversation;
}

function marked(fake: FakeGateway, key: string): number {
  return fake.platform.conversations().filter((c) => c.marker === key).length;
}

function request(ctx: Ctx, index: number): DeliverRequest {
  const found = ctx.observed.requests[index];
  if (found === undefined) throw new Error(`no request ${String(index)}`);
  return found;
}

async function step(ctx: Ctx, ms = 1000): Promise<void> {
  ctx.fake.platform.advance(ms);
  await ctx.sender.tick();
}

async function healthRows(ctx: Ctx) {
  return ctx.store.db.selectFrom('transport_health').selectAll().orderBy('space').execute();
}

/** The gateway's transport items, every raise, oldest first. */
async function transportItems(ctx: Ctx) {
  return ctx.store.db
    .selectFrom('operator_item')
    .selectAll()
    .where('item_key', '=', `transport:${ctx.observed.gateway.kind}`)
    .orderBy('raise_no')
    .execute();
}

async function activeTransportItems(ctx: Ctx) {
  return (await transportItems(ctx)).filter((item) => item.cleared_at === null);
}

async function eventCount(ctx: Ctx, kind: 'from_you_raised' | 'from_you_cleared') {
  return (await ctx.store.db.selectFrom('event').select('id').where('kind', '=', kind).execute())
    .length;
}

async function unblock(ctx: Ctx, seed: Seed): Promise<void> {
  await scanTransaction(ctx.store, testConfig, (trx) =>
    trx.updateTable('block').set({ state: 'unblocked' }).where('id', '=', seed.blockId).execute(),
  );
}

/** An open row with an empty key, so the sender kills it as invalid. */
function invalidOpen(ctx: Ctx, seed: Seed): Promise<number> {
  return insertRow(ctx, 'conversation.open', `conversation.open:block:${String(seed.blockId)}`, {
    key: '',
    title: 'bad',
    text: 'bad',
    persona: PERSONA,
    taskId: seed.taskId,
    blockId: seed.blockId,
    commentId: null,
  });
}

/** A reply row written directly under `parent`, as an older producer could have left it. */
async function replyRow(ctx: Ctx, seed: Seed, commentId: number, parent: number): Promise<number> {
  const id = await insertRow(
    ctx,
    'conversation.reply',
    `conversation.reply:comment:${String(commentId)}`,
    {
      key: seed.key,
      text: 'late',
      persona: PERSONA,
      taskId: seed.taskId,
      blockId: seed.blockId,
      commentId,
    },
    parent,
  );
  await scanTransaction(ctx.store, testConfig, (trx) =>
    trx
      .updateTable('comment')
      .set({ delivery_state: 'pending' })
      .where('id', '=', commentId)
      .execute(),
  );
  return id;
}

describe('producers', () => {
  it('writes one open per block, idempotent by its dedupe key', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const ids = await scanTransaction(ctx.store, testConfig, async (trx) => {
      const input = {
        blockId: seed.blockId,
        commentId: seed.commentId,
        persona: PERSONA,
        at: ctx.fake.platform.now(),
      };
      return [await enqueueConversationOpen(trx, input), await enqueueConversationOpen(trx, input)];
    });
    expect(ids[0]).not.toBeNull();
    expect(ids[1]).toBe(ids[0]);
    const rows = await ctx.store.db.selectFrom('outbox').selectAll().execute();
    expect(rows.map((r) => [r.kind, r.state])).toEqual([['conversation.open', 'pending']]);
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBe('pending');
  });

  it("leaves nothing when the caller's transaction rolls back", async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    await expect(
      scanTransaction(ctx.store, testConfig, async (trx) => {
        await enqueueConversationOpen(trx, {
          blockId: seed.blockId,
          commentId: seed.commentId,
          persona: PERSONA,
          at: ctx.fake.platform.now(),
        });
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect(await ctx.store.db.selectFrom('outbox').selectAll().execute()).toEqual([]);
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBeNull();
  });

  it('writes nothing for a block by the operator or not addressed to the operator', async () => {
    const ctx = setup();
    for (const block of [{ author: 'operator' as const }, { addressee: 'worker' as const }]) {
      const seed = await seedBlock(ctx, block);
      const id = await scanTransaction(ctx.store, testConfig, (trx) =>
        enqueueConversationOpen(trx, {
          blockId: seed.blockId,
          commentId: null,
          persona: PERSONA,
          at: ctx.fake.platform.now(),
        }),
      );
      expect(id).toBeNull();
    }
    expect(await ctx.store.db.selectFrom('outbox').selectAll().execute()).toEqual([]);
  });

  it('chains each reply to the previous thread row', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const c2 = await addComment(ctx, seed, 'option A');
    const c3 = await addComment(ctx, seed, 'option B');
    const r1 = await enqueueReply(ctx, c2);
    const r2 = await enqueueReply(ctx, c3);
    expect((await outboxRow(ctx, r1)).parent_outbox_id).toBe(openId);
    expect((await outboxRow(ctx, r2)).parent_outbox_id).toBe(r1);
    expect((await outboxRow(ctx, r1)).kind).toBe('conversation.reply');
    expect((await commentRow(ctx, c2)).delivery_state).toBe('pending');
  });

  it('writes no reply for a block without an open row', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const id = await scanTransaction(ctx.store, testConfig, (trx) =>
      enqueueConversationReply(trx, {
        commentId: seed.commentId,
        persona: PERSONA,
        at: ctx.fake.platform.now(),
      }),
    );
    expect(id).toBeNull();
  });

  it('writes no reply when the thread tail is dead', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    await enqueueOpen(ctx, seed);
    await unblock(ctx, seed);
    await ctx.sender.tick();
    const c2 = await addComment(ctx, seed, 'too late');
    const id = await scanTransaction(ctx.store, testConfig, (trx) =>
      enqueueConversationReply(trx, {
        commentId: c2,
        persona: PERSONA,
        at: ctx.fake.platform.now(),
      }),
    );
    expect(id).toBeNull();
    expect(await ctx.store.db.selectFrom('outbox').selectAll().execute()).toHaveLength(1);
    expect((await commentRow(ctx, c2)).delivery_state).toBeNull();
  });

  it('writes no reply when the open died for an invalid payload', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    await invalidOpen(ctx, seed);
    await ctx.sender.tick();
    const c2 = await addComment(ctx, seed, 'too late');
    const id = await scanTransaction(ctx.store, testConfig, (trx) =>
      enqueueConversationReply(trx, {
        commentId: c2,
        persona: PERSONA,
        at: ctx.fake.platform.now(),
      }),
    );
    expect(id).toBeNull();
    expect((await commentRow(ctx, c2)).delivery_state).toBeNull();
  });

  it("sends the caller's persona and starts the text with the task key", async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    await enqueueOpen(ctx, seed);
    await ctx.sender.tick();
    const sent = request(ctx, 0);
    expect(sent.persona).toEqual(PERSONA);
    expect(sent.body[0]).toEqual({
      kind: 'paragraph',
      children: [{ kind: 'text', text: seed.key }],
    });
    expect(sent.target).toMatchObject({ kind: 'open', space: 'orchestrators' });
    expect(sent.target.kind === 'open' && sent.target.title.startsWith(seed.key)).toBe(true);
  });
});

/** A seeded block made an operator conversation in a thread a user started on the fake. */
async function started(ctx: Ctx) {
  const seed = await seedBlock(ctx, { author: 'operator', addressee: 'curator' });
  const root = await ctx.fake.platform.inject({
    kind: 'message',
    space: 'orchestrators',
    author: userIdSchema.parse('operator'),
    text: '@cur hello',
  });
  if (root.conversation === undefined || root.message === undefined) throw new Error('no root');
  const conversation = root.conversation;
  const at = ctx.fake.platform.now().toISOString();
  await ctx.store.transaction(async (trx) => {
    await trx
      .updateTable('block')
      .set({ addressee_spur_project: 'cur' })
      .where('id', '=', seed.blockId)
      .execute();
    await trx
      .insertInto('conversation')
      .values({
        gateway: ctx.fake.kind,
        ref: conversation,
        space: 'orchestrators',
        task_id: seed.taskId,
        block_id: seed.blockId,
        purpose: 'block',
        state: 'open',
        root_message_ref: root.message ?? '',
        after_message_ref: null,
        created_at: at,
      })
      .execute();
  });
  return { seed, conversation };
}

describe('operator conversation threads', () => {
  it('replies in the thread the operator started, with no open row as parent', async () => {
    const ctx = setup('slack-like', 0);
    const { seed, conversation } = await started(ctx);
    const first = await enqueueReply(ctx, seed.commentId);
    const second = await enqueueReply(ctx, await addComment(ctx, seed, 'and more'));
    expect(await outboxRow(ctx, first)).toMatchObject({ parent_outbox_id: null });
    expect(await outboxRow(ctx, second)).toMatchObject({ parent_outbox_id: first });
    expect(JSON.parse((await outboxRow(ctx, second)).payload)).toMatchObject({
      targetConversation: conversation,
    });
    await ctx.sender.tick();
    await ctx.sender.tick();
    expect(ctx.observed.requests.map((request) => request.target)).toEqual([
      { kind: 'reply', conversation },
      { kind: 'reply', conversation },
    ]);
    expect(externalConversation(await outboxRow(ctx, second))).toBe(conversation);
    expect((await commentRow(ctx, seed.commentId)).conversation_ref).toBe(conversation);
  });

  it('posts a notice as a plain board reply in its thread', async () => {
    const ctx = setup('slack-like', 0);
    const { conversation } = await started(ctx);
    await scanTransaction(ctx.store, testConfig, (trx) =>
      enqueueConversationNotice(trx, {
        conversation,
        text: 'No addressee.',
        at: ctx.fake.platform.now(),
      }),
    );
    await ctx.sender.tick();
    expect(ctx.observed.requests).toEqual([
      expect.objectContaining({
        target: { kind: 'reply', conversation },
        persona: { name: 'board', role: 'board' },
        body: [{ kind: 'paragraph', children: [{ kind: 'text', text: 'No addressee.' }] }],
      }),
    ]);
    const [row] = await ctx.store.db.selectFrom('outbox').selectAll().execute();
    expect(row?.state).toBe('done');
    expect(externalConversation(row ?? { external_ref: null })).toBe(conversation);
  });
});

describe('Slack off', () => {
  /** Rows a gateway would send: every outbox row but doorbells. */
  async function gatewayRows(ctx: Ctx): Promise<number> {
    const rows = await ctx.store.db
      .selectFrom('outbox')
      .select('id')
      .where('kind', '!=', 'doorbell')
      .execute();
    return rows.length;
  }

  /** A pending `conversation.open` row of `seed`, written directly as Slack on would have. */
  function openRow(ctx: Ctx, seed: Seed): Promise<number> {
    return insertRow(ctx, 'conversation.open', `conversation.open:block:${String(seed.blockId)}`, {
      key: seed.key,
      title: `${seed.key} needs a decision`,
      text: 'which way?',
      persona: PERSONA,
      taskId: seed.taskId,
      blockId: seed.blockId,
      commentId: null,
    });
  }

  type Produce = (ctx: Ctx, seed: Seed, trx: Trx, at: Date) => Promise<number | null | undefined>;

  const producers: [string, (ctx: Ctx, seed: Seed) => Promise<number | null>, Produce][] = [
    [
      'raiseItem',
      () => Promise.resolve(null),
      async (_ctx, seed, trx, at) =>
        (
          await raiseItem(trx, {
            itemKey: `worker:B${String(seed.blockId)}`,
            kind: 'worker_not_reading',
            text: `worker is not reading ${seed.key}`,
            url: 'https://github.com/o/r/issues/1',
            taskId: seed.taskId,
            blockId: null,
            at,
          })
        ).line_outbox_id,
    ],
    [
      'enqueueBoardFeedLine',
      () => Promise.resolve(null),
      (_ctx, _seed, trx, at) =>
        enqueueBoardFeedLine(trx, {
          dedupeKey: 'feed.line:board:off',
          itemKey: 'board:off',
          text: 'board line',
          title: 'board',
          at,
        }),
    ],
    [
      'enqueueCuratorAnswerLine',
      () => Promise.resolve(null),
      async (_ctx, seed, trx, at) => {
        await enqueueCuratorAnswerLine(trx, {
          taskId: seed.taskId,
          key: seed.key,
          url: '',
          blockId: seed.blockId,
          commentId: seed.commentId,
          asker: 'proj/sess-2',
          question: 'which way?',
          answer: 'left',
          persona: PERSONA,
          answeredBy: 'cur/sess-1',
          at,
        });
        return undefined;
      },
    ],
    [
      'enqueueFeedEdit',
      (ctx, seed) => feedLine(ctx, seed.key, `edit:${String(seed.blockId)}`),
      (_ctx, seed, trx, at) =>
        lineOf(trx, `feed.line:edit:${String(seed.blockId)}`).then((lineId) =>
          enqueueFeedEdit(trx, {
            itemKey: `edit:${String(seed.blockId)}`,
            raise: 1,
            lineId,
            key: seed.key,
            taskId: seed.taskId,
            summary: 'needs you',
            url: '',
            by: 'operator',
            at,
          }),
        ),
    ],
    [
      'enqueueTokenCard',
      (ctx, seed) => feedLine(ctx, seed.key, `token:${String(seed.blockId)}`),
      (_ctx, seed, trx, at) =>
        lineOf(trx, `feed.line:token:${String(seed.blockId)}`).then((parent) =>
          enqueueTokenCard(trx, {
            itemId: seed.blockId,
            parent,
            card: {
              name: 'laptop',
              folder: '/work',
              createdAt: at.toISOString(),
              approvedAt: at.toISOString(),
            },
            at,
          }),
        ),
    ],
    [
      'enqueueConversationOpen',
      () => Promise.resolve(null),
      (_ctx, seed, trx, at) =>
        enqueueConversationOpen(trx, {
          blockId: seed.blockId,
          commentId: seed.commentId,
          persona: PERSONA,
          at,
        }),
    ],
    [
      'enqueueConversationReply',
      openRow,
      (_ctx, seed, trx, at) =>
        enqueueConversationReply(trx, { commentId: seed.commentId, persona: PERSONA, at }),
    ],
    [
      'enqueueConversationClose',
      openRow,
      async (_ctx, seed, trx, at) => {
        await enqueueConversationClose(trx, {
          blockId: seed.blockId,
          outcome: 'unblocked',
          actor: 'operator',
          at,
        });
        return undefined;
      },
    ],
    [
      'enqueueConversationNotice',
      () => Promise.resolve(null),
      async (_ctx, _seed, trx, at) => {
        await enqueueConversationNotice(trx, {
          conversation: conversationRefSchema.parse('C000000001:1.0001'),
          text: 'No addressee.',
          at,
        });
        return undefined;
      },
    ],
  ];

  async function lineOf(trx: Trx, dedupeKey: string): Promise<number> {
    const row = await trx
      .selectFrom('outbox')
      .select('id')
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirstOrThrow();
    return row.id;
  }

  it.each(producers)('%s writes no gateway row', async (_name, before, produce) => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    await before(ctx, seed);
    const seeded = await gatewayRows(ctx);
    const at = ctx.fake.platform.now();
    const result = await scanTransaction(ctx.store, slackOffConfig, (trx) =>
      produce(ctx, seed, trx, at),
    );
    // enqueueCuratorAnswerLine, enqueueConversationClose and enqueueConversationNotice return
    // nothing; the row count checks them.
    if (result !== undefined) expect(result).toBeNull();
    expect(await gatewayRows(ctx)).toBe(seeded);
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBeNull();
  });

  it('raises a secret-like item with no line and no secret-post item', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const token = ['xoxb', '123', 'abc'].join('-');
    const item = await scanTransaction(ctx.store, slackOffConfig, (trx) =>
      raiseItem(trx, {
        itemKey: 'worker:secret',
        kind: 'worker_not_reading',
        text: `Please inspect ${token}`,
        url: 'https://github.com/o/r/issues/1',
        taskId: seed.taskId,
        blockId: null,
        at: ctx.fake.platform.now(),
      }),
    );
    expect(item.line_outbox_id).toBeNull();
    const items = await ctx.store.db.selectFrom('operator_item').select('item_key').execute();
    expect(items).toEqual([{ item_key: 'worker:secret' }]);
    expect(await gatewayRows(ctx)).toBe(0);
  });

  // A queued reply retired by a start without Slack is no thread's tail; a retired open leaves
  // no thread, so nothing replies to it.
  it.each([
    ['a posted open', true],
    ['a retired open', false],
  ])('after Slack off and on, a thread with %s', async (_name, posted) => {
    const ctx = setup('slack-like', 0);
    const seed = await seedBlock(ctx);
    const open = await enqueueOpen(ctx, seed);
    if (posted) await ctx.sender.tick();
    const queued = await enqueueReply(ctx, await addComment(ctx, seed, 'queued'));
    const now = () => ctx.fake.platform.now();
    const base = { store: ctx.store, spur: ctx.spur.spur, now };
    await createSender({ ...base, config: slackOffConfig }).recover();
    ctx.sender = createSender({ ...base, config: testConfig, gateway: ctx.observed.gateway });
    await ctx.sender.recover();
    expect(await outboxRow(ctx, queued)).toMatchObject({ state: 'dead', last_error: 'slack off' });
    const sent = ctx.observed.requests.length;
    const comment = await addComment(ctx, seed, 'after Slack is back');
    const reply = await scanTransaction(ctx.store, testConfig, async (trx) => {
      const id = await enqueueConversationReply(trx, {
        commentId: comment,
        persona: PERSONA,
        at: now(),
      });
      await enqueueConversationClose(trx, {
        blockId: seed.blockId,
        outcome: 'done',
        actor: 'operator',
        at: now(),
      });
      return id;
    });
    await step(ctx);
    await step(ctx);
    const conversation = externalConversation(await outboxRow(ctx, open));
    expect(ctx.observed.requests.slice(sent).map((request) => request.target)).toEqual(
      posted
        ? [
            { kind: 'reply', conversation },
            { kind: 'close', conversation },
          ]
        : [],
    );
    expect(reply === null).toBe(!posted);
    expect(await outboxRow(ctx, queued)).toMatchObject({ state: 'dead', last_error: 'slack off' });
  });

  it('still writes a doorbell', async () => {
    const ctx = setup();
    const id = await scanTransaction(ctx.store, slackOffConfig, (trx) =>
      enqueueDoorbell(trx, {
        notificationId: 1,
        ring: 1,
        session: 'sess-1',
        text: 'ring',
        at: ctx.fake.platform.now(),
      }),
    );
    const rows = await ctx.store.db.selectFrom('outbox').select(['id', 'kind', 'state']).execute();
    expect(rows).toEqual([{ id, kind: 'doorbell', state: 'pending' }]);
  });
});

describe('kind priority', () => {
  it('delivers a due open before a due close in orchestrators', async () => {
    const ctx = setup();
    const a = await seedBlock(ctx);
    const openA = await enqueueOpen(ctx, a);
    await ctx.sender.tick();
    await closeRow(ctx, a, openA);
    const b = await seedBlock(ctx);
    await enqueueOpen(ctx, b);
    await step(ctx);
    expect(request(ctx, 1).target.kind).toBe('open');
    await step(ctx);
    expect(request(ctx, 2).target.kind).toBe('close');
  });

  it('sends conversation rows before feed rows and each into its space', async () => {
    const ctx = setup();
    const a = await seedBlock(ctx);
    const openA = await enqueueOpen(ctx, a);
    await ctx.sender.tick();
    expect(request(ctx, 0).target).toMatchObject({ kind: 'open', space: 'orchestrators' });
    await feedLine(ctx, a.key, 'item-1');
    await closeRow(ctx, a, openA);
    await step(ctx);
    expect(ctx.observed.requests.map((r) => r.target.kind)).toEqual(['open', 'close', 'open']);
    expect(request(ctx, 2).target).toMatchObject({ kind: 'open', space: 'feed' });
  });
});

describe('limiter', () => {
  it('sends at most one row per space per interval', async () => {
    const ctx = setup('slack-like', 1000);
    for (let i = 0; i < 3; i++) await enqueueOpen(ctx, await seedBlock(ctx));
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    await step(ctx, 500);
    expect(ctx.observed.requests).toHaveLength(1);
    await step(ctx, 500);
    expect(ctx.observed.requests).toHaveLength(2);
  });

  it('does not throttle one space by another', async () => {
    const ctx = setup('slack-like', 1000);
    const seed = await seedBlock(ctx);
    await enqueueOpen(ctx, seed);
    await feedLine(ctx, seed.key, 'item-1');
    await ctx.sender.tick();
    expect(ctx.observed.requests.map((r) => r.target)).toMatchObject([
      { space: 'orchestrators' },
      { space: 'feed' },
    ]);
  });

  it('reschedules a rate-limited row without stalling the next one', async () => {
    const ctx = setup();
    const first = await enqueueOpen(ctx, await seedBlock(ctx));
    const second = await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.rateLimitNext(30_000);
    const t0 = ctx.fake.platform.now().getTime();
    await ctx.sender.tick();
    expect((await outboxRow(ctx, first)).next_at).toBe(new Date(t0 + 30_000).toISOString());
    await step(ctx);
    expect(request(ctx, 1).key).toBe((await outboxRow(ctx, second)).dedupe_key);
    expect((await outboxRow(ctx, second)).state).toBe('done');
  });

  it('starts the space interval when the send starts, after a slow earlier send', async () => {
    const ctx = setup('slack-like', 1000);
    const slow = slowOrchestrators(ctx, 900);
    const seed = await seedBlock(ctx);
    await enqueueOpen(ctx, seed);
    await feedLine(ctx, seed.key, 'item-1');
    await feedLine(ctx, seed.key, 'item-2');
    await slow.sender.tick();
    await step({ ...ctx, sender: slow.sender }, 100);
    await step({ ...ctx, sender: slow.sender }, 900);
    expect(slow.starts.get('feed')).toHaveLength(2);
    expect(gaps(slow.starts)).toEqual([]);
  });

  it('runs overlapping ticks one after another', async () => {
    const ctx = setup('slack-like', 1000);
    const slow = slowOrchestrators(ctx, 1000);
    for (let i = 0; i < 2; i++) {
      const seed = await seedBlock(ctx);
      await enqueueOpen(ctx, seed);
      await feedLine(ctx, seed.key, `item-${String(i)}`);
    }
    await Promise.all([slow.sender.tick(), slow.sender.tick()]);
    for (let i = 0; i < 3; i++) await step({ ...ctx, sender: slow.sender });
    const keys = ctx.observed.requests.map((r) => r.key);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(keys.length);
    expect(gaps(slow.starts)).toEqual([]);
  });

  it('keeps the space slot across a restart', async () => {
    const ctx = setup('slack-like', 1000);
    for (let i = 0; i < 2; i++) await enqueueOpen(ctx, await seedBlock(ctx));
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    const restarted = await restart(ctx, 1000);
    await restarted.sender.tick();
    await step(restarted, 999);
    expect(ctx.observed.requests).toHaveLength(1);
    await step(restarted, 1);
    expect(ctx.observed.requests).toHaveLength(2);
  });
});

/** Reopens the store and makes a new sender on it, as a daemon restart does. */
async function restart(
  ctx: Ctx,
  spaceIntervalMs?: number,
  config: Config = testConfig,
): Promise<Ctx> {
  await ctx.store.close();
  const store = openStore(ctx.file);
  stores.push(store);
  const sender = createSender({
    store,
    config,
    gateway: ctx.observed.gateway,
    spur: ctx.spur.spur,
    now: () => ctx.fake.platform.now(),
    ...(spaceIntervalMs === undefined ? {} : { spaceIntervalMs }),
  });
  await sender.recover();
  return { ...ctx, store, sender };
}

describe('tick', () => {
  async function crashAfterClaim(ctx: Ctx): Promise<void> {
    let transactions = 0;
    const store: Store = {
      ...ctx.store,
      transaction(fn) {
        transactions += 1;
        if (transactions === 2) {
          return ctx.store.close().then(() => Promise.reject(new Error('crash before send start')));
        }
        return scanTransaction(ctx.store, testConfig, fn);
      },
    };
    const sender = createSender({
      config: testConfig,
      store,
      gateway: ctx.observed.gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
      spaceIntervalMs: 0,
    });
    await expect(sender.tick()).rejects.toThrow('crash before send start');
  }

  it('restores never-started crash claims so stale opens and pre-send edits cancel', async () => {
    const ctx = setup('slack-like', 0);
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const feedId = await feedLine(ctx, seed.key, 'crash-feed');
    await crashAfterClaim(ctx);
    const restarted = await restart(ctx, 0);
    for (const id of [openId, feedId]) {
      expect(await outboxRow(restarted, id)).toMatchObject({
        state: 'pending',
        uncertain: 0,
        attempts: 0,
        attempt_started: 0,
      });
    }
    await unblock(restarted, seed);
    const editId = await feedEdit(restarted, seed.key, 'crash-feed', feedId);
    await restarted.sender.tick();
    for (const id of [openId, feedId, editId]) {
      expect(await outboxRow(restarted, id)).toMatchObject({
        state: 'dead',
        last_error: 'superseded',
      });
    }
    expect(ctx.observed.requests).toHaveLength(0);
  });

  it('keeps a prior uncertain claim unchanged if it crashes before start', async () => {
    const ctx = setup('slack-like', 0);
    const id = await feedLine(ctx, 'o/r#46', 'uncertain-crash');
    const at = ctx.fake.platform.now().toISOString();
    await scanTransaction(ctx.store, testConfig, (trx) =>
      trx
        .updateTable('outbox')
        .set({ uncertain: 1, attempts: 2, first_attempt_at: at, first_delivery_at: at })
        .where('id', '=', id)
        .execute(),
    );
    await crashAfterClaim(ctx);
    const restarted = await restart(ctx, 0);
    expect(await outboxRow(restarted, id)).toMatchObject({
      state: 'pending',
      uncertain: 1,
      attempts: 2,
      attempt_started: 0,
      first_attempt_at: at,
      first_delivery_at: at,
      next_at: at,
    });
  });

  it('requeues an unstarted lane so a pre-send edit still cancels it after restart', async () => {
    const ctx = setup('slack-like', 0);
    const openId = await enqueueOpen(ctx, await seedBlock(ctx));
    const feedId = await feedLine(ctx, 'o/r#46', 'shutdown-feed');
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      async deliver(request) {
        if (request.target.kind === 'open' && request.target.space === 'orchestrators') {
          entered.resolve(undefined);
          await release.promise;
        }
        return ctx.observed.gateway.deliver(request);
      },
    };
    const sender = createSender({
      config: testConfig,
      store: ctx.store,
      gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
      spaceIntervalMs: 0,
    });
    const controller = new AbortController();
    const ticking = sender.tick(controller.signal);
    await entered.promise;
    controller.abort();
    release.resolve(undefined);
    await ticking;
    expect(ctx.observed.requests).toHaveLength(1);
    expect((await outboxRow(ctx, openId)).state).toBe('done');
    expect(await outboxRow(ctx, feedId)).toMatchObject({
      state: 'pending',
      uncertain: 0,
      attempts: 0,
      first_attempt_at: null,
      first_delivery_at: null,
    });

    const editId = await feedEdit(ctx, 'o/r#46', 'shutdown-feed', feedId);
    const restarted = await restart(ctx, 0);
    expect(await outboxRow(restarted, feedId)).toMatchObject({ state: 'pending', uncertain: 0 });
    await restarted.sender.tick();
    for (const id of [feedId, editId]) {
      expect(await outboxRow(restarted, id)).toMatchObject({
        state: 'dead',
        last_error: 'superseded',
      });
    }
    expect(ctx.observed.requests).toHaveLength(1);
  });

  it('requeues all unstarted lanes so a stale open still cancels after restart', async () => {
    const ctx = setup('slack-like', 0);
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const feedId = await feedLine(ctx, seed.key, 'stale-lane');
    const previousAt = ctx.fake.platform.now().toISOString();
    await scanTransaction(ctx.store, testConfig, (trx) =>
      trx
        .updateTable('outbox')
        .set({
          attempts: 2,
          uncertain: 1,
          first_attempt_at: previousAt,
          first_delivery_at: previousAt,
        })
        .where('id', '=', feedId)
        .execute(),
    );
    const claimed = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let transactions = 0;
    const store: Store = {
      ...ctx.store,
      transaction(fn) {
        transactions += 1;
        const run = scanTransaction(ctx.store, testConfig, fn);
        if (transactions !== 1) return run;
        return run.then(async (value) => {
          claimed.resolve(undefined);
          await release.promise;
          return value;
        });
      },
    };
    const sender = createSender({
      config: testConfig,
      store,
      gateway: ctx.observed.gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
      spaceIntervalMs: 0,
    });
    const controller = new AbortController();
    const ticking = sender.tick(controller.signal);
    await claimed.promise;
    controller.abort();
    release.resolve(undefined);
    await ticking;
    expect(await outboxRow(ctx, openId)).toMatchObject({
      state: 'pending',
      uncertain: 0,
      attempts: 0,
    });
    expect(await outboxRow(ctx, feedId)).toMatchObject({
      state: 'pending',
      uncertain: 1,
      attempts: 2,
      first_attempt_at: previousAt,
      first_delivery_at: previousAt,
    });
    await unblock(ctx, seed);
    const restarted = await restart(ctx, 0);
    await restarted.sender.tick();
    expect(await outboxRow(restarted, openId)).toMatchObject({
      state: 'dead',
      last_error: 'superseded',
    });
    expect((await outboxRow(restarted, feedId)).state).toBe('done');
    expect(ctx.observed.requests).toHaveLength(1);
  });

  it('finishes a stamped attempt before stopping', async () => {
    const ctx = setup('slack-like', 0);
    const id = await feedLine(ctx, 'o/r#46', 'stamped-lane');
    const stamped = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let transactions = 0;
    const store: Store = {
      ...ctx.store,
      transaction(fn) {
        transactions += 1;
        const run = scanTransaction(ctx.store, testConfig, fn);
        if (transactions !== 2) return run;
        return run.then(async (value) => {
          stamped.resolve(undefined);
          await release.promise;
          return value;
        });
      },
    };
    const sender = createSender({
      config: testConfig,
      store,
      gateway: ctx.observed.gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
      spaceIntervalMs: 0,
    });
    const controller = new AbortController();
    const ticking = sender.tick(controller.signal);
    await stamped.promise;
    controller.abort();
    release.resolve(undefined);
    await ticking;
    expect((await outboxRow(ctx, id)).state).toBe('done');
    expect(ctx.observed.requests).toHaveLength(1);
  });

  it('runs the next tick after one that rejected', async () => {
    const ctx = setup();
    await enqueueOpen(ctx, await seedBlock(ctx));
    let fail = true;
    const store: Store = {
      ...ctx.store,
      transaction: (fn) => {
        if (!fail) return scanTransaction(ctx.store, testConfig, fn);
        fail = false;
        return Promise.reject(new Error('disk full'));
      },
    };
    const sender = createSender({
      config: testConfig,
      store,
      gateway: ctx.observed.gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
    });
    const first = sender.tick();
    const second = sender.tick();
    await expect(first).rejects.toThrow('disk full');
    await second;
    expect(ctx.observed.requests).toHaveLength(1);
  });

  /** A sender whose `failAt`-th store transaction rejects once without running. */
  function failingTransaction(ctx: Ctx, failAt: number): Sender {
    let transactions = 0;
    const store: Store = {
      ...ctx.store,
      transaction(fn) {
        transactions += 1;
        if (transactions === failAt) return Promise.reject(new Error('disk I/O error'));
        return scanTransaction(ctx.store, testConfig, fn);
      },
    };
    return createSender({
      config: testConfig,
      store,
      gateway: ctx.observed.gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
      spaceIntervalMs: 0,
    });
  }

  async function threeLanes(ctx: Ctx): Promise<number[]> {
    const seed = await seedBlock(ctx);
    return [
      await enqueueOpen(ctx, seed),
      await feedLine(ctx, seed.key, 'lane-feed'),
      await insertRow(ctx, 'doorbell', 'doorbell:lanes', { session: 'sess-1', text: 'ping' }),
    ];
  }

  it('returns the claims of a tick whose send start failed to later ticks', async () => {
    const ctx = setup('slack-like', 0);
    const ids = await threeLanes(ctx);
    // Transaction 1 claims all three lanes; transaction 2 is the first send start.
    const sender = failingTransaction(ctx, 2);
    await expect(sender.tick()).rejects.toThrow('disk I/O error');
    ctx.fake.platform.advance(1000);
    await sender.tick();
    for (const id of ids) expect(await outboxRow(ctx, id)).toMatchObject({ state: 'done' });
    expect(ctx.observed.requests).toHaveLength(2);
    expect(ctx.spur.sends).toHaveLength(1);
  });

  it('returns a claim whose result failed to record as uncertain', async () => {
    const ctx = setup('slack-like', 0);
    const [openId = 0, ...rest] = await threeLanes(ctx);
    // Transaction 3 records the open, which the gateway already posted.
    const sender = failingTransaction(ctx, 3);
    await expect(sender.tick()).rejects.toThrow('disk I/O error');
    ctx.fake.platform.advance(1000);
    await sender.tick();
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'done', uncertain: 1 });
    expect(request(ctx, 1)).toMatchObject({ key: request(ctx, 0).key, maybeSent: true });
    expect(marked(ctx.fake, request(ctx, 0).key)).toBe(1);
    for (const id of rest) expect(await outboxRow(ctx, id)).toMatchObject({ state: 'done' });
    expect(ctx.spur.sends).toHaveLength(1);
  });
});

/**
 * A sender whose orchestrators opens take `ms` on the platform clock before they post. It logs
 * when each open starts, per space.
 */
function slowOrchestrators(ctx: Ctx, ms: number) {
  const starts = new Map<string, number[]>();
  const gateway: Gateway = {
    ...ctx.observed.gateway,
    async deliver(request) {
      if (request.target.kind === 'open') {
        const space = request.target.space;
        starts.set(space, [...(starts.get(space) ?? []), ctx.fake.platform.now().getTime()]);
        if (space === 'orchestrators') ctx.fake.platform.advance(ms);
      }
      return ctx.observed.gateway.deliver(request);
    },
  };
  const sender = createSender({
    config: testConfig,
    store: ctx.store,
    gateway,
    spur: ctx.spur.spur,
    now: () => ctx.fake.platform.now(),
    spaceIntervalMs: 1000,
  });
  return { sender, starts, gateway };
}

/** Two sends into one space that started less than 1000 ms apart. */
function gaps(starts: Map<string, number[]>): string[] {
  return [...starts].flatMap(([space, times]) =>
    times.slice(1).flatMap((t, i) => {
      const gap = t - (times[i] ?? 0);
      return gap < 1000 ? [`${space}: ${String(gap)} ms`] : [];
    }),
  );
}

describe('maybeSent', () => {
  it('passes maybeSent after an uncertain retry and leaves one thread', async () => {
    const ctx = setup('slack-like');
    const id = await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, id)).toMatchObject({ state: 'pending', uncertain: 1 });
    const firstDeliveryAt = (await outboxRow(ctx, id)).first_delivery_at;
    expect(firstDeliveryAt).not.toBeNull();
    expect(request(ctx, 0).firstAttemptAt?.toISOString()).toBe(firstDeliveryAt);
    // A known retry after an unknown one keeps the row uncertain.
    ctx.fake.platform.rateLimitNext(1000);
    await step(ctx);
    expect((await outboxRow(ctx, id)).uncertain).toBe(1);
    await step(ctx);
    const key = request(ctx, 0).key;
    expect(ctx.observed.requests.slice(1).map((r) => [r.key, r.maybeSent])).toEqual([
      [key, true],
      [key, true],
    ]);
    expect(ctx.observed.requests.slice(1).map((r) => r.firstAttemptAt?.toISOString())).toEqual([
      firstDeliveryAt,
      firstDeliveryAt,
    ]);
    expect(marked(ctx.fake, key)).toBe(1);
    expect(await ctx.store.db.selectFrom('conversation').selectAll().execute()).toHaveLength(1);
    expect((await outboxRow(ctx, id)).state).toBe('done');
  });

  it('keeps maybeSent false after a known retry', async () => {
    const ctx = setup('slack-like');
    const id = await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.rateLimitNext(1000);
    await ctx.sender.tick();
    expect((await outboxRow(ctx, id)).uncertain).toBe(0);
    await step(ctx);
    expect(request(ctx, 0).maybeSent).toBe(false);
    expect(request(ctx, 1).maybeSent).toBe(false);
  });

  it('leaves a legacy uncertain row unbounded on retry', async () => {
    const ctx = setup('slack-like');
    const id = await enqueueOpen(ctx, await seedBlock(ctx));
    await scanTransaction(ctx.store, testConfig, (trx) =>
      trx.updateTable('outbox').set({ uncertain: 1 }).where('id', '=', id).execute(),
    );

    await ctx.sender.tick();

    expect(request(ctx, 0).maybeSent).toBe(true);
    expect(request(ctx, 0).firstAttemptAt).toBeUndefined();
    expect((await outboxRow(ctx, id)).first_delivery_at).toBeNull();
  });
});

describe('delivered records refs', () => {
  it('keeps one conversation across open, replies and close', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const c2 = await addComment(ctx, seed, 'option A');
    const c3 = await addComment(ctx, seed, 'option B');
    const r1 = await enqueueReply(ctx, c2);
    const r2 = await enqueueReply(ctx, c3);
    const closeId = await closeRow(ctx, seed, r2);
    await ctx.sender.tick();
    for (let i = 0; i < 3; i++) await step(ctx);

    const conversation = await ctx.store.db
      .selectFrom('conversation')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(conversation).toMatchObject({
      gateway: ctx.observed.gateway.kind,
      space: 'orchestrators',
      purpose: 'block',
      state: 'closed',
      block_id: seed.blockId,
      task_id: seed.taskId,
    });
    expect(conversation.closed_at).not.toBeNull();
    expect(ctx.observed.requests.slice(1).map((r) => r.target)).toEqual([
      { kind: 'reply', conversation: conversation.ref },
      { kind: 'reply', conversation: conversation.ref },
      { kind: 'close', conversation: conversation.ref },
    ]);
    for (const id of [openId, r1, r2, closeId]) {
      const row = await outboxRow(ctx, id);
      expect(row.state).toBe('done');
      expect(externalConversation(row)).toBe(conversation.ref);
    }
    const comments = await Promise.all([seed.commentId, c2, c3].map((id) => commentRow(ctx, id)));
    expect(comments.map((c) => [c.delivery_state, c.conversation_ref])).toEqual([
      ['delivered', conversation.ref],
      ['delivered', conversation.ref],
      ['delivered', conversation.ref],
    ]);
    expect(new Set(comments.map((c) => c.message_ref)).size).toBe(3);
    expect(conversation.root_message_ref).toBe(comments[0]?.message_ref);
    const key = request(ctx, 0).key;
    expect(ctx.fake.platform.conversations().filter((c) => c.marker === key)).toEqual([
      expect.objectContaining({ ref: conversation.ref, done: true }),
    ]);
  });

  it.each(['resolved', ''])('closes a thread with the close text %j', async (text) => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const closeId = await closeRow(ctx, seed, openId, text);
    await ctx.sender.tick();
    await step(ctx);

    const conversation = await ctx.store.db
      .selectFrom('conversation')
      .selectAll()
      .executeTakeFirstOrThrow();
    const close = request(ctx, 1);
    expect(close.target).toEqual({ kind: 'close', conversation: conversation.ref });
    expect(close.body).toEqual(text === '' ? [] : renderBody(seed.key, text));
    expect(ctx.fake.platform.messages().filter((m) => m.marker === close.key)).toHaveLength(
      text === '' ? 0 : 1,
    );
    expect(ctx.fake.platform.conversations()).toEqual([
      expect.objectContaining({ ref: conversation.ref, done: true }),
    ]);
    const row = await outboxRow(ctx, closeId);
    expect(row.state).toBe('done');
    expect(externalConversation(row)).toBe(conversation.ref);
    expect(conversation.state).toBe('closed');
  });

  it('records a feed line conversation and edits its message', async () => {
    const ctx = setup('slack-like');
    const line = await feedLine(ctx, 'o/r#7', 'item-1');
    await ctx.sender.tick();
    const edit = await feedEdit(ctx, 'o/r#7', 'item-1', line);
    await step(ctx);
    const conversation = await ctx.store.db
      .selectFrom('conversation')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(conversation).toMatchObject({ purpose: 'feed_line', space: 'feed', block_id: null });
    const lineRow = await outboxRow(ctx, line);
    const lineRef = JSON.parse(lineRow.external_ref ?? 'null') as { message: string };
    expect(request(ctx, 1).target).toEqual({ kind: 'edit', message: lineRef.message });
    expect(request(ctx, 1).body).toEqual(renderBody('o/r#7', 'cleared'));
    const editRow = await outboxRow(ctx, edit);
    expect(editRow.state).toBe('done');
    expect(externalConversation(editRow)).toBe(conversation.ref);
  });

  it('probe catches deliver inside a transaction', async () => {
    const ctx = setup();
    const probe = observeGateway(ctx.fake, ctx.file);
    const req: DeliverRequest = {
      key: 'probe',
      maybeSent: false,
      target: { kind: 'open', space: 'orchestrators', title: 'probe' },
      persona: PERSONA,
      body: [],
    };
    await scanTransaction(ctx.store, testConfig, () => probe.gateway.deliver(req));
    expect(probe.violations).toHaveLength(1);
  });
});

describe('reviews space', () => {
  function raiseOn(ctx: Ctx, config: Config, seed: Seed, itemKey: string) {
    return scanTransaction(ctx.store, config, (trx) =>
      raiseItem(trx, {
        itemKey,
        kind: 'worker_not_reading',
        text: `${itemKey} on ${seed.key}`,
        url: 'https://github.com/o/r/pull/1',
        taskId: seed.taskId,
        blockId: null,
        at: ctx.fake.platform.now(),
      }),
    );
  }

  async function clear(ctx: Ctx, config: Config, itemId: number): Promise<void> {
    await scanTransaction(ctx.store, config, (trx) =>
      clearItem(trx, itemId, ctx.fake.platform.now()),
    );
  }

  async function stored(ctx: Ctx) {
    const rows = await ctx.store.db
      .selectFrom('outbox')
      .select(['dedupe_key', 'space'])
      .orderBy('id')
      .execute();
    return Object.fromEntries(rows.map((row) => [row.dedupe_key, row.space]));
  }

  async function slots(ctx: Ctx) {
    const rows = await ctx.store.db.selectFrom('space_slot').select('space').execute();
    return rows.map((row) => row.space).sort();
  }

  function targetSpaces(ctx: Ctx) {
    return Object.fromEntries(
      ctx.observed.requests.map((r) => [r.key, r.target.kind === 'open' ? r.target.space : null]),
    );
  }

  function lineMessage(row: { external_ref: string | null }): string {
    return (JSON.parse(row.external_ref ?? 'null') as { message: string }).message;
  }

  it.each([
    ['set', reviewsConfig, 'reviews'],
    ['unset', testConfig, null],
  ] as const)(
    'routes a feed line by its task flow with the reviews space %s',
    async (_name, config, space) => {
      const ctx = setup('slack-like', undefined, config);
      const reviews = await seedBlock(ctx, { flow: 'reviews' });
      const dev = await seedBlock(ctx);
      await raiseOn(ctx, config, reviews, 'review-wait:1');
      await raiseOn(ctx, config, dev, 'worker:dev');
      await scanTransaction(ctx.store, config, async (trx) => {
        const at = ctx.fake.platform.now();
        await enqueueCuratorAnswerLine(trx, {
          taskId: reviews.taskId,
          key: reviews.key,
          url: '',
          blockId: reviews.blockId,
          commentId: reviews.commentId,
          asker: 'proj/sess-2',
          question: 'which way?',
          answer: 'left',
          persona: PERSONA,
          answeredBy: 'cur/sess-1',
          at,
        });
        await enqueueBoardFeedLine(trx, {
          dedupeKey: 'feed.line:board:live',
          itemKey: 'board:live',
          text: 'board line',
          title: 'board',
          at,
        });
      });
      const curatorKey = `feed.line:curator-answer:comment:${String(reviews.commentId)}`;
      expect(await stored(ctx)).toEqual({
        'feed.line:review-wait:1:1': space,
        'feed.line:worker:dev:1': null,
        [curatorKey]: space,
        'feed.line:board:live': null,
      });

      await ctx.sender.tick();
      // The reviews lane has its own slot: its first line goes in the same tick as the feed's.
      expect(
        ctx.observed.requests.map((r) => (r.target.kind === 'open' ? r.target.space : null)).sort(),
      ).toEqual(space === null ? ['feed'] : ['feed', 'reviews']);
      for (let i = 0; i < 4; i++) await step(ctx);
      expect(targetSpaces(ctx)).toEqual({
        'feed.line:review-wait:1:1': space ?? 'feed',
        'feed.line:worker:dev:1': 'feed',
        [curatorKey]: space ?? 'feed',
        'feed.line:board:live': 'feed',
      });
      expect(await slots(ctx)).toEqual(space === null ? ['feed'] : ['feed', 'reviews']);
    },
  );

  it('records a reviews line conversation and edits its message in the reviews lane', async () => {
    const ctx = setup('slack-like', undefined, reviewsConfig);
    const seed = await seedBlock(ctx, { flow: 'reviews' });
    const item = await raiseOn(ctx, reviewsConfig, seed, 'review-missing:1');
    await ctx.sender.tick();
    await clear(ctx, reviewsConfig, item.id);
    await step(ctx);
    const conversation = await ctx.store.db
      .selectFrom('conversation')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(conversation).toMatchObject({ purpose: 'feed_line', space: 'reviews' });
    const line = await outboxRow(ctx, item.line_outbox_id ?? 0);
    expect(request(ctx, 0).target).toMatchObject({ kind: 'open', space: 'reviews' });
    expect(request(ctx, 1).target).toEqual({ kind: 'edit', message: lineMessage(line) });
    expect(await stored(ctx)).toEqual({
      'feed.line:review-missing:1:1': 'reviews',
      'feed.line.edit:review-missing:1:1': 'reviews',
    });
    expect(await slots(ctx)).toEqual(['reviews']);
  });

  it('edits a line posted before the reviews space was set in the feed lane', async () => {
    const before = setup('slack-like');
    const seed = await seedBlock(before, { flow: 'reviews' });
    const item = await raiseOn(before, testConfig, seed, 'review-wait:2');
    await before.sender.tick();
    const ctx = await restart(before, undefined, reviewsConfig);
    await clear(ctx, reviewsConfig, item.id);
    await step(ctx);
    const line = await outboxRow(ctx, item.line_outbox_id ?? 0);
    expect(request(ctx, 0).target).toMatchObject({ kind: 'open', space: 'feed' });
    expect(request(ctx, 1).target).toEqual({ kind: 'edit', message: lineMessage(line) });
    expect(await stored(ctx)).toEqual({
      'feed.line:review-wait:2:1': null,
      'feed.line.edit:review-wait:2:1': null,
    });
    expect(await slots(ctx)).toEqual(['feed']);
  });

  it('after the reviews space is removed, edits a reviews line there and sends unsent ones to the feed', async () => {
    const before = setup('slack-like', undefined, reviewsConfig);
    const seed = await seedBlock(before, { flow: 'reviews' });
    const posted = await raiseOn(before, reviewsConfig, seed, 'review-wait:3');
    await before.sender.tick();
    const unsent = await raiseOn(before, reviewsConfig, seed, 'review-unreported:3');
    const gateway = before.observed.gateway.kind;
    await scanTransaction(before.store, reviewsConfig, async (trx) => {
      const since = before.fake.platform.now().toISOString();
      await trx
        .insertInto('transport_health')
        .values({
          gateway,
          space: 'reviews',
          reason: 'space_not_configured',
          since,
          probe_at: since,
        })
        .execute();
      await raiseItem(trx, {
        itemKey: `transport:${gateway}`,
        kind: 'transport_health',
        text: `${gateway} delivery down since ${since} (space_not_configured)`,
        url: '',
        taskId: null,
        blockId: null,
        at: before.fake.platform.now(),
      });
    });
    expect(await activeTransportItems(before)).toHaveLength(1);

    const ctx = await restart(before, undefined, testConfig);
    expect(await healthRows(ctx)).toEqual([]);
    expect(await activeTransportItems(ctx)).toEqual([]);
    await clear(ctx, testConfig, posted.id);
    for (let i = 0; i < 3; i++) await step(ctx);

    const line = await outboxRow(ctx, posted.line_outbox_id ?? 0);
    expect(request(ctx, 0).target).toMatchObject({ kind: 'open', space: 'reviews' });
    expect(targetSpaces(ctx)).toEqual({
      'feed.line:review-wait:3:1': 'reviews',
      'feed.line:review-unreported:3:1': 'feed',
      'feed.line.edit:review-wait:3:1': null,
    });
    expect(
      ctx.observed.requests.find((r) => r.key === 'feed.line.edit:review-wait:3:1')?.target,
    ).toEqual({ kind: 'edit', message: lineMessage(line) });
    expect(await stored(ctx)).toEqual({
      'feed.line:review-wait:3:1': 'reviews',
      'feed.line:review-unreported:3:1': null,
      'feed.line.edit:review-wait:3:1': 'reviews',
    });
    expect((await outboxRow(ctx, unsent.line_outbox_id ?? 0)).state).toBe('done');
    expect(await slots(ctx)).toEqual(['feed', 'reviews']);
  });
});

describe('system block threads in the feed space', () => {
  const feedBlocks: Config = {
    ...testConfig,
    slack: { ...testConfig.slack, systemBlocksInFeed: true },
  };
  const feedBlocksReviews: Config = {
    ...reviewsConfig,
    slack: { ...reviewsConfig.slack, systemBlocksInFeed: true },
  };
  const system = { author: 'system', addressee: 'operator' } as const;

  async function closeBlock(ctx: Ctx, config: Config, seed: Seed): Promise<void> {
    const at = ctx.fake.platform.now();
    await scanTransaction(ctx.store, config, async (trx) => {
      await trx
        .updateTable('block')
        .set({
          state: 'unblocked',
          outcome: 'done',
          unblocked_by: 'operator',
          unblocked_at: at.toISOString(),
        })
        .where('id', '=', seed.blockId)
        .execute();
      await enqueueConversationClose(trx, {
        blockId: seed.blockId,
        outcome: 'done',
        actor: 'operator',
        at,
      });
    });
  }

  /** The stored space of every thread row of `seed`, by kind, in id order. */
  async function threadSpaces(ctx: Ctx, seed: Seed) {
    const rows = await ctx.store.db
      .selectFrom('outbox')
      .select(['kind', 'space', 'payload'])
      .where('kind', 'like', 'conversation.%')
      .orderBy('id')
      .execute();
    return rows
      .filter((row) => (JSON.parse(row.payload) as { blockId?: number }).blockId === seed.blockId)
      .map((row) => [row.kind, row.space]);
  }

  async function blockConversation(ctx: Ctx, seed: Seed) {
    return ctx.store.db
      .selectFrom('conversation')
      .selectAll()
      .where('block_id', '=', seed.blockId)
      .executeTakeFirstOrThrow();
  }

  async function slots(ctx: Ctx) {
    const rows = await ctx.store.db.selectFrom('space_slot').select('space').execute();
    return rows.map((row) => row.space).sort();
  }

  it.each([
    ['on, dev task', feedBlocks, system, 'feed'],
    ['on, reviews task, reviews set', feedBlocksReviews, { ...system, flow: 'reviews' }, 'reviews'],
    ['on, reviews task, no reviews', feedBlocks, { ...system, flow: 'reviews' }, 'feed'],
    ['off, reviews set', reviewsConfig, { ...system, flow: 'reviews' }, null],
    ['on, agent author', feedBlocks, { flow: 'reviews' }, null],
  ] as const)(
    'routes a system block thread by author and flow: %s',
    async (_name, config, block, space) => {
      const ctx = setup('slack-like', undefined, config);
      const seed = await seedBlock(ctx, block);
      await enqueueOpen(ctx, seed, config);
      await ctx.sender.tick();
      expect(request(ctx, 0).target).toMatchObject({
        kind: 'open',
        space: space ?? 'orchestrators',
      });
      expect(await blockConversation(ctx, seed)).toMatchObject({
        purpose: 'block',
        space: space ?? 'orchestrators',
      });
      await enqueueReply(ctx, await addComment(ctx, seed, 'more'), config);
      await closeBlock(ctx, config, seed);
      expect(await threadSpaces(ctx, seed)).toEqual([
        ['conversation.open', space],
        ['conversation.reply', space],
        ['conversation.close', space],
      ]);
    },
  );

  it('writes no open for a block the operator raised', async () => {
    const ctx = setup('slack-like', undefined, feedBlocks);
    const seed = await seedBlock(ctx, { author: 'operator' });
    const id = await scanTransaction(ctx.store, feedBlocks, (trx) =>
      enqueueConversationOpen(trx, {
        blockId: seed.blockId,
        commentId: null,
        persona: PERSONA,
        at: ctx.fake.platform.now(),
      }),
    );
    expect(id).toBeNull();
    expect(await ctx.store.db.selectFrom('outbox').selectAll().execute()).toEqual([]);
  });

  it('posts the reply and close of a system block in its feed thread', async () => {
    const ctx = setup('slack-like', undefined, feedBlocks);
    const seed = await seedBlock(ctx, system);
    await enqueueOpen(ctx, seed, feedBlocks);
    await ctx.sender.tick();
    await enqueueReply(ctx, await addComment(ctx, seed, 'option A'), feedBlocks);
    await closeBlock(ctx, feedBlocks, seed);
    for (let i = 0; i < 2; i++) await step(ctx);

    const conversation = await blockConversation(ctx, seed);
    expect(conversation).toMatchObject({ purpose: 'block', space: 'feed', state: 'closed' });
    expect(ctx.observed.requests.map((r) => r.target)).toEqual([
      expect.objectContaining({ kind: 'open', space: 'feed' }),
      { kind: 'reply', conversation: conversation.ref },
      { kind: 'close', conversation: conversation.ref },
    ]);
    expect(await threadSpaces(ctx, seed)).toEqual([
      ['conversation.open', 'feed'],
      ['conversation.reply', 'feed'],
      ['conversation.close', 'feed'],
    ]);
    expect(await slots(ctx)).toEqual(['feed']);
    expect(ctx.fake.platform.conversations()).toEqual([
      expect.objectContaining({ ref: conversation.ref, done: true }),
    ]);
  });

  it('answers and recovers a system block in its feed thread', async () => {
    const ctx = setup('slack-like', undefined, feedBlocks);
    const seed = await seedBlock(ctx, system);
    await scanTransaction(ctx.store, feedBlocks, (trx) =>
      trx
        .updateTable('block')
        .set({ type: 'needs_input' })
        .where('id', '=', seed.blockId)
        .execute(),
    );
    await enqueueOpen(ctx, seed, feedBlocks);
    await ctx.sender.tick();
    const conversation = await blockConversation(ctx, seed);
    expect(conversation.space).toBe('feed');
    // No inbound sink is live: the answer is only found by recovery.
    ctx.fake.platform.advance(1000);
    await ctx.fake.platform.inject({
      kind: 'message',
      conversation: conversationRefSchema.parse(conversation.ref),
      author: userIdSchema.parse('operator'),
      text: 'Answer in the feed',
    });
    const inbound = createInbound({
      store: ctx.store,
      gateway: ctx.fake,
      config: feedBlocks,
      clock: { now: () => ctx.fake.platform.now().getTime() },
    });
    await inbound.recover();

    expect(
      await ctx.store.db
        .selectFrom('comment')
        .select(['author', 'conversation_ref'])
        .where('text', '=', 'Answer in the feed')
        .execute(),
    ).toEqual([{ author: 'operator', conversation_ref: conversation.ref }]);
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select('state')
        .where('id', '=', seed.blockId)
        .executeTakeFirst(),
    ).toEqual({ state: 'unblocked' });
    await step(ctx);
    const close = ctx.observed.requests.find((r) => r.target.kind === 'close');
    expect(close?.target).toEqual({ kind: 'close', conversation: conversation.ref });
    expect((await threadSpaces(ctx, seed)).at(-1)).toEqual(['conversation.close', 'feed']);
  });

  it.each([
    ['off then on', testConfig, feedBlocks, null],
    ['on then off', feedBlocks, testConfig, 'feed'],
  ] as const)(
    'keeps a thread in the space its open row was written with (%s)',
    async (_name, first, second, space) => {
      const before = setup('slack-like', undefined, first);
      const seed = await seedBlock(before, system);
      await enqueueOpen(before, seed, first);
      await before.sender.tick();
      const ctx = await restart(before, undefined, second);
      await enqueueReply(ctx, await addComment(ctx, seed, 'later'), second);
      await closeBlock(ctx, second, seed);
      for (let i = 0; i < 2; i++) await step(ctx);

      const conversation = await blockConversation(ctx, seed);
      expect(conversation.space).toBe(space ?? 'orchestrators');
      expect(ctx.observed.requests.slice(1).map((r) => r.target)).toEqual([
        { kind: 'reply', conversation: conversation.ref },
        { kind: 'close', conversation: conversation.ref },
      ]);
      expect(await threadSpaces(ctx, seed)).toEqual([
        ['conversation.open', space],
        ['conversation.reply', space],
        ['conversation.close', space],
      ]);
      expect(await slots(ctx)).toEqual([space ?? 'orchestrators']);
    },
  );

  /**
   * A reviews thread an operator reply registered while its open row was still unsent, as after a
   * permalink timeout; the thread is posted straight to the fake, past the sender.
   */
  async function registerThread(ctx: Ctx, seed: Seed): Promise<string> {
    const result = await ctx.fake.deliver({
      key: `registered:${String(seed.blockId)}`,
      maybeSent: false,
      target: { kind: 'open', space: 'reviews', title: 'registered' },
      persona: PERSONA,
      body: [],
    });
    if (result.status !== 'delivered' || result.conversation === undefined) {
      throw new Error('no registered thread');
    }
    const ref = result.conversation;
    await scanTransaction(ctx.store, feedBlocksReviews, (trx) =>
      insertConversation(trx, {
        gateway: ctx.fake.kind,
        ref,
        rootMessage: result.message,
        at: ctx.fake.platform.now().toISOString(),
        blockId: seed.blockId,
        space: 'reviews',
      }),
    );
    return ref;
  }

  type Kind = 'conversation.open' | 'conversation.reply' | 'conversation.close';
  type Sent =
    { kind: 'open'; space: 'feed' } | { kind: 'reply' | 'close'; thread: 'feed' | 'reviews' };

  it.each<[string, (ctx: Ctx, seed: Seed) => Promise<void>, [Kind, 'feed' | 'reviews'][], Sent[]]>([
    [
      'an unsent open and its reply move to the feed',
      async (ctx, seed) => {
        await enqueueOpen(ctx, seed, feedBlocksReviews);
        await enqueueReply(ctx, await addComment(ctx, seed, 'unsent'), feedBlocksReviews);
      },
      [
        ['conversation.open', 'feed'],
        ['conversation.reply', 'feed'],
      ],
      [
        { kind: 'open', space: 'feed' },
        { kind: 'reply', thread: 'feed' },
      ],
    ],
    [
      'an unsent open and two chained replies move to the feed',
      async (ctx, seed) => {
        await enqueueOpen(ctx, seed, feedBlocksReviews);
        await enqueueReply(ctx, await addComment(ctx, seed, 'first'), feedBlocksReviews);
        await enqueueReply(ctx, await addComment(ctx, seed, 'second'), feedBlocksReviews);
      },
      [
        ['conversation.open', 'feed'],
        ['conversation.reply', 'feed'],
        ['conversation.reply', 'feed'],
      ],
      [
        { kind: 'open', space: 'feed' },
        { kind: 'reply', thread: 'feed' },
        { kind: 'reply', thread: 'feed' },
      ],
    ],
    [
      'a reply under an open posted in reviews stays',
      async (ctx, seed) => {
        await enqueueOpen(ctx, seed, feedBlocksReviews);
        await ctx.sender.tick();
        await enqueueReply(ctx, await addComment(ctx, seed, 'posted'), feedBlocksReviews);
      },
      [
        ['conversation.open', 'reviews'],
        ['conversation.reply', 'reviews'],
      ],
      [{ kind: 'reply', thread: 'reviews' }],
    ],
    [
      'a close under an open posted in reviews stays',
      async (ctx, seed) => {
        await enqueueOpen(ctx, seed, feedBlocksReviews);
        await ctx.sender.tick();
        await closeBlock(ctx, feedBlocksReviews, seed);
      },
      [
        ['conversation.open', 'reviews'],
        ['conversation.close', 'reviews'],
      ],
      [{ kind: 'close', thread: 'reviews' }],
    ],
    [
      'a close of a thread registered while the open is unsent stays',
      async (ctx, seed) => {
        const open = await enqueueOpen(ctx, seed, feedBlocksReviews);
        // A timed-out open may have been posted, so closing its block does not cancel it.
        await ctx.store.db
          .updateTable('outbox')
          .set({ uncertain: 1 })
          .where('id', '=', open)
          .execute();
        await registerThread(ctx, seed);
        await closeBlock(ctx, feedBlocksReviews, seed);
      },
      [
        ['conversation.open', 'feed'],
        ['conversation.close', 'reviews'],
        ['conversation.close', 'feed'],
      ],
      [
        { kind: 'open', space: 'feed' },
        { kind: 'close', thread: 'reviews' },
        { kind: 'close', thread: 'feed' },
      ],
    ],
    [
      'a reply under the close of a registered thread stays',
      async (ctx, seed) => {
        await enqueueOpen(ctx, seed, feedBlocksReviews);
        const lateThread = conversationRefSchema.parse(await registerThread(ctx, seed));
        await scanTransaction(ctx.store, feedBlocksReviews, (trx) =>
          enqueueConversationClose(trx, {
            blockId: seed.blockId,
            outcome: 'done',
            actor: 'operator',
            at: ctx.fake.platform.now(),
            lateThread,
          }),
        );
        await enqueueReply(ctx, await addComment(ctx, seed, 'after'), feedBlocksReviews);
      },
      [
        ['conversation.open', 'feed'],
        ['conversation.close', 'reviews'],
        ['conversation.reply', 'reviews'],
      ],
      [
        { kind: 'open', space: 'feed' },
        { kind: 'close', thread: 'reviews' },
        { kind: 'reply', thread: 'reviews' },
      ],
    ],
  ])('after the reviews space is removed: %s', async (_name, arrange, spaces, sent) => {
    const before = setup('slack-like', undefined, feedBlocksReviews);
    const seed = await seedBlock(before, { ...system, flow: 'reviews' });
    await arrange(before, seed);
    const sentBefore = before.observed.requests.length;
    expect(await threadSpaces(before, seed)).toEqual(spaces.map(([kind]) => [kind, 'reviews']));

    const ctx = await restart(before, undefined, feedBlocks);
    expect(await threadSpaces(ctx, seed)).toEqual(spaces);
    for (let i = 0; i < 4; i++) await step(ctx);

    // One thread per space: the one posted or registered in reviews, the one opened in the feed.
    const threads = await ctx.store.db
      .selectFrom('conversation')
      .select(['ref', 'space'])
      .where('block_id', '=', seed.blockId)
      .orderBy('space')
      .execute();
    const used = new Set(sent.map((s) => (s.kind === 'open' ? s.space : s.thread)));
    expect(threads.map((t) => t.space)).toEqual([...used].sort());
    const ref = (space: string) => threads.find((t) => t.space === space)?.ref;
    // Spaces send in no fixed order, so both lists sort by where each delivery goes; then every
    // expected delivery is matched to its own request, and two equal ones need two requests.
    const where = (kind: string, to: string | undefined) => `${kind} ${to ?? ''}`;
    const targets = ctx.observed.requests
      .slice(sentBefore)
      .map((r) => ({
        at: where(
          r.target.kind,
          'space' in r.target
            ? r.target.space
            : 'conversation' in r.target
              ? r.target.conversation
              : r.target.message,
        ),
        target: r.target,
      }))
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((t) => t.target);
    const expected = sent
      .map((s): { at: string; target: unknown } =>
        s.kind === 'open'
          ? { at: where(s.kind, s.space), target: expect.objectContaining(s) }
          : {
              at: where(s.kind, ref(s.thread)),
              target: { kind: s.kind, conversation: ref(s.thread) },
            },
      )
      .sort((a, b) => a.at.localeCompare(b.at));
    expect(targets).toEqual(expected.map((e) => e.target));
  });

  /** An uncertain reviews open with a reviews thread registered, after a start without reviews. */
  async function rehomedOpen() {
    const before = setup('slack-like', undefined, feedBlocksReviews);
    const seed = await seedBlock(before, { ...system, flow: 'reviews' });
    const open = await enqueueOpen(before, seed, feedBlocksReviews);
    await before.store.db
      .updateTable('outbox')
      .set({ uncertain: 1 })
      .where('id', '=', open)
      .execute();
    const thread = await registerThread(before, seed);
    return { before, seed, thread };
  }

  /** The close row of `seed` aimed at `thread`. */
  async function closeOf(ctx: Ctx, seed: Seed, thread: string): Promise<number> {
    const rows = await ctx.store.db
      .selectFrom('outbox')
      .select(['id', 'payload'])
      .where('kind', '=', 'conversation.close')
      .execute();
    const row = rows.find((r) => {
      const payload = JSON.parse(r.payload) as { blockId?: number; targetConversation?: string };
      return payload.blockId === seed.blockId && payload.targetConversation === thread;
    });
    if (row === undefined) throw new Error('no close row');
    return row.id;
  }

  /** A posted block thread of `seed` under `config`, as a delivered open leaves it. */
  async function posted(config: Config, block: Parameters<typeof seedBlock>[1]) {
    const ctx = setup('slack-like', undefined, config);
    const seed = await seedBlock(ctx, block);
    await enqueueOpen(ctx, seed, config);
    await ctx.sender.tick();
    return { ctx, seed, thread: (await blockConversation(ctx, seed)).ref };
  }

  it.each<
    [string, () => Promise<{ ctx: Ctx; id: number; thread: string }>, 'feed' | 'reviews' | null]
  >([
    [
      'a reply under a feed open',
      async () => {
        const { ctx, seed, thread } = await posted(feedBlocks, system);
        const id = await enqueueReply(ctx, await addComment(ctx, seed, 'more'), feedBlocks);
        return { ctx, id, thread };
      },
      'feed',
    ],
    [
      'a reply queued after a start without reviews under a close kept in reviews',
      async () => {
        const { before, seed, thread } = await rehomedOpen();
        await scanTransaction(before.store, feedBlocksReviews, (trx) =>
          enqueueConversationClose(trx, {
            blockId: seed.blockId,
            outcome: 'done',
            actor: 'operator',
            at: before.fake.platform.now(),
            lateThread: conversationRefSchema.parse(thread),
          }),
        );
        const ctx = await restart(before, undefined, feedBlocks);
        const id = await enqueueReply(ctx, await addComment(ctx, seed, 'followup'), feedBlocks);
        return { ctx, id, thread };
      },
      'reviews',
    ],
    [
      'a close aimed at a thread registered in reviews',
      async () => {
        const { before, seed, thread } = await rehomedOpen();
        const ctx = await restart(before, undefined, feedBlocks);
        await closeBlock(ctx, feedBlocks, seed);
        return { ctx, id: await closeOf(ctx, seed, thread), thread };
      },
      'reviews',
    ],
    [
      'a close aimed at a feed thread',
      async () => {
        const { ctx, seed, thread } = await posted(feedBlocks, system);
        await closeBlock(ctx, feedBlocks, seed);
        return { ctx, id: await closeOf(ctx, seed, thread), thread };
      },
      'feed',
    ],
    [
      'a reply with the key off',
      async () => {
        const { ctx, seed, thread } = await posted(testConfig, system);
        const id = await enqueueReply(ctx, await addComment(ctx, seed, 'more'), testConfig);
        return { ctx, id, thread };
      },
      null,
    ],
    [
      'an operator conversation reply',
      async () => {
        const ctx = setup('slack-like', undefined, feedBlocks);
        const { seed, conversation } = await started(ctx);
        return {
          ctx,
          id: await enqueueReply(ctx, seed.commentId, feedBlocks),
          thread: conversation,
        };
      },
      null,
    ],
  ])(
    'a reply or close takes the lane of the thread it posts to: %s',
    async (_name, arrange, space) => {
      const { ctx, id, thread } = await arrange();
      const row = await outboxRow(ctx, id);
      expect(row.space).toBe(space);
      for (let i = 0; i < 4; i++) await step(ctx);
      const sent = ctx.observed.requests.filter((r) => r.key === row.dedupe_key);
      expect(sent.map((r) => r.target)).toEqual([
        { kind: row.kind === 'conversation.close' ? 'close' : 'reply', conversation: thread },
      ]);
    },
  );
});

describe('feed line segments', () => {
  const URL = 'https://github.com/o/r/issues/7';
  const SEGMENTS = [
    { kind: 'text', text: 'read ' },
    { kind: 'code', text: 'board task o/r#7' },
  ] as const;

  function segmentLine(ctx: Ctx, item: string, extra: object): Promise<number> {
    return insertRow(ctx, 'feed.line', `feed.line:${item}`, {
      key: 'o/r#7',
      title: 'o/r#7 line',
      text: 'read board task o/r#7',
      persona: PERSONA,
      itemKey: item,
      ...extra,
    });
  }

  it('delivers the segments under a linked key', async () => {
    const ctx = setup('slack-like');
    await segmentLine(ctx, 'item-1', { url: URL, segments: SEGMENTS });
    await ctx.sender.tick();
    expect(request(ctx, 0).body).toEqual([
      { kind: 'paragraph', children: [{ kind: 'link', url: URL, text: 'o/r#7' }] },
      { kind: 'quote', children: SEGMENTS },
    ]);
  });

  it('delivers the segments under a plain key', async () => {
    const ctx = setup('slack-like');
    await segmentLine(ctx, 'item-1', { segments: SEGMENTS });
    await ctx.sender.tick();
    expect(request(ctx, 0).body).toEqual([
      { kind: 'paragraph', children: [{ kind: 'text', text: 'o/r#7' }] },
      { kind: 'quote', children: SEGMENTS },
    ]);
  });

  it('delivers a line without segments as before', async () => {
    const ctx = setup('slack-like');
    await segmentLine(ctx, 'item-1', {});
    await segmentLine(ctx, 'item-2', { url: URL });
    await ctx.sender.tick();
    await step(ctx);
    expect(ctx.observed.requests.map((each) => each.body)).toEqual([
      renderBody('o/r#7', 'read board task o/r#7'),
      [
        { kind: 'paragraph', children: [{ kind: 'link', url: URL, text: 'o/r#7' }] },
        { kind: 'quote', children: [{ kind: 'text', text: 'read board task o/r#7' }] },
      ],
    ]);
  });

  it.each([
    ['text that differs from its segments', { text: 'read board task o/r#8', segments: SEGMENTS }],
    [
      'a code segment with a line break',
      {
        text: 'read board\ntask',
        segments: [
          { kind: 'text', text: 'read ' },
          { kind: 'code', text: 'board\ntask' },
        ],
      },
    ],
    [
      'an empty code segment',
      { text: 'read ', segments: [...SEGMENTS.slice(0, 1), { kind: 'code', text: '' }] },
    ],
  ])('never sends a line with %s', async (_name, extra) => {
    const ctx = setup('slack-like');
    const id = await segmentLine(ctx, 'item-1', extra);
    await ctx.sender.tick();
    const row = await outboxRow(ctx, id);
    expect(row.state).toBe('dead');
    expect(row.last_error).toMatch(/^invalid payload/);
    expect(ctx.observed.requests).toHaveLength(0);
  });
});

describe('failures', () => {
  it('30 min of retry gives post_failed', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const id = await enqueueOpen(ctx, seed);
    for (let i = 0; i < 31; i++) {
      expect((await outboxRow(ctx, id)).state).toBe('pending');
      ctx.fake.platform.rateLimitNext(60_000);
      await step(ctx, 60_000);
    }
    const row = await outboxRow(ctx, id);
    expect(row.state).toBe('post_failed');
    expect(row.last_error).not.toBeNull();
    expect(ctx.observed.requests).toHaveLength(31);
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBe('post_failed');
  });

  it('starts the retry window when the send starts, after a slow earlier send', async () => {
    const ctx = setup();
    const slow = slowOrchestrators(ctx, 31 * 60_000);
    // The feed send times out; the fake produces the retry.
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      deliver(request) {
        if (request.target.kind === 'open' && request.target.space === 'feed') {
          ctx.fake.platform.timeoutNext({ visible: false });
        }
        return slow.gateway.deliver(request);
      },
    };
    const sender = createSender({
      config: testConfig,
      store: ctx.store,
      gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
    });
    const seed = await seedBlock(ctx);
    await enqueueOpen(ctx, seed);
    const line = await feedLine(ctx, seed.key, 'item-1');
    // The open takes 31 min, so the feed line's first attempt starts 31 min after its claim.
    await sender.tick();
    const feedStart = slow.starts.get('feed')?.[0] ?? 0;
    expect(await outboxRow(ctx, line)).toMatchObject({
      state: 'pending',
      first_attempt_at: new Date(feedStart).toISOString(),
    });
  });

  it('message failure is final at once', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const id = await enqueueOpen(ctx, seed);
    ctx.fake.platform.failNextPermanently({ scope: 'message', reason: 'r' });
    await ctx.sender.tick();
    await step(ctx, 60_000);
    expect(ctx.observed.requests).toHaveLength(1);
    expect(await outboxRow(ctx, id)).toMatchObject({ state: 'post_failed', last_error: 'r' });
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBe('post_failed');
    expect(await healthRows(ctx)).toEqual([]);
  });
});

describe('doorbell via SpurPort', () => {
  it('sends the text verbatim', async () => {
    const ctx = setup();
    const id = await insertRow(ctx, 'doorbell', 'doorbell:1', { session: 'sess-1', text: 'ping' });
    await ctx.sender.tick();
    expect(ctx.spur.sends).toEqual([['sess-1', 'ping']]);
    expect(await outboxRow(ctx, id)).toMatchObject({ state: 'done', external_ref: null });
  });

  it('keeps a failed send pending and resends the same text', async () => {
    const ctx = setup();
    const id = await insertRow(ctx, 'doorbell', 'doorbell:1', { session: 'sess-1', text: 'ping' });
    ctx.spur.throwNext('spur down');
    await ctx.sender.tick();
    expect(await outboxRow(ctx, id)).toMatchObject({
      state: 'pending',
      uncertain: 1,
      last_error: 'spur down',
    });
    await step(ctx);
    expect(ctx.spur.sends).toEqual([['sess-1', 'ping']]);
    expect((await outboxRow(ctx, id)).state).toBe('done');
    expect(ctx.spur.keys).toEqual(['doorbell:1', 'doorbell:1']);
  });

  it('sends the same key after recover and a different key for each row', async () => {
    const ctx = setup();
    const first = await insertRow(ctx, 'doorbell', 'doorbell:1', { session: 'sess-1', text: 'a' });
    await ctx.store.db
      .updateTable('outbox')
      .set({ state: 'in_flight' })
      .where('id', '=', first)
      .execute();
    await ctx.sender.recover();
    await ctx.sender.tick();
    await insertRow(ctx, 'doorbell', 'doorbell:2', { session: 'sess-1', text: 'b' });
    await step(ctx, 60_000);
    expect((await outboxRow(ctx, first)).state).toBe('done');
    expect(ctx.spur.keys).toEqual(['doorbell:1', 'doorbell:2']);
  });

  it('keeps a doorbell refused for its token pending past 30 min', async () => {
    const ctx = setup();
    const id = await insertRow(ctx, 'doorbell', 'doorbell:1', { session: 'sess-1', text: 'ping' });
    for (let i = 0; i < 32; i++) {
      ctx.spur.throwNext(
        new SessionSourceAuthError('session provider provider send failed with HTTP 401'),
      );
      await step(ctx, 60_000);
    }
    expect(await outboxRow(ctx, id)).toMatchObject({
      state: 'pending',
      first_attempt_at: null,
      last_error: expect.stringContaining('HTTP 401') as unknown,
    });
    expect(ctx.spur.sends).toEqual([]);
    await step(ctx, 60_000);
    expect(await outboxRow(ctx, id)).toMatchObject({ state: 'done' });
    expect(ctx.spur.sends).toEqual([['sess-1', 'ping']]);
  });

  it('ends an author ring Spur rejects', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const key = `doorbell:comment:${String(seed.commentId)}:revision:1`;
    const id = await insertRow(ctx, 'doorbell', key, { session: 'sess-1', text: 'ping' });
    ctx.spur.throwNext(new SpurRejectedError('Spur send failed with HTTP 404: x'));
    await ctx.sender.tick();
    expect(await outboxRow(ctx, id)).toMatchObject({
      state: 'dead',
      last_error: 'Spur send failed with HTTP 404: x',
    });
    const events = await ctx.store.db
      .selectFrom('event')
      .select(['task_id', 'payload'])
      .where('kind', '=', 'doorbell_undelivered')
      .execute();
    expect(events.map((e) => ({ ...e, payload: JSON.parse(e.payload) as unknown }))).toEqual([
      {
        task_id: seed.taskId,
        payload: { doorbell: key, reason: 'Spur send failed with HTTP 404: x' },
      },
    ]);
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select(['kind', 'item_key', 'task_id'])
        .where('kind', '=', 'answer_author_unavailable')
        .execute(),
    ).toEqual([
      {
        kind: 'answer_author_unavailable',
        item_key: `doorbell:unavailable:${key}`,
        task_id: seed.taskId,
      },
    ]);
    await step(ctx, 60_000);
    expect(ctx.spur.sends).toEqual([]);
  });
});

describe('dependencies', () => {
  it('a close never goes before its open', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const reply = await enqueueReply(ctx, await addComment(ctx, seed, 'more'));
    await closeRow(ctx, seed, reply);
    ctx.fake.platform.timeoutNext({ visible: false });
    await ctx.sender.tick();
    await step(ctx);
    expect((await outboxRow(ctx, openId)).state).toBe('done');
    expect(ctx.observed.requests.map((r) => r.target.kind)).toEqual(['open', 'open']);
    await step(ctx);
    await step(ctx);
    const conversation = externalConversation(await outboxRow(ctx, openId));
    expect(ctx.observed.requests.slice(2).map((r) => r.target)).toEqual([
      { kind: 'reply', conversation },
      { kind: 'close', conversation },
    ]);
  });

  it('stale open is cancelled with its dependents', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const c2 = await addComment(ctx, seed, 'more');
    const reply = await enqueueReply(ctx, c2);
    const close = await closeRow(ctx, seed, reply);
    await scanTransaction(ctx.store, testConfig, (trx) =>
      trx.updateTable('block').set({ state: 'unblocked' }).where('id', '=', seed.blockId).execute(),
    );
    await ctx.sender.tick();
    for (const id of [openId, reply, close]) {
      expect(await outboxRow(ctx, id)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    }
    for (const id of [seed.commentId, c2]) {
      expect((await commentRow(ctx, id)).delivery_state).toBe('superseded');
    }
    expect(ctx.observed.requests).toHaveLength(0);
  });

  it('a reply written after its open died is cancelled on the next tick', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    await unblock(ctx, seed);
    await ctx.sender.tick();
    expect((await outboxRow(ctx, openId)).state).toBe('dead');
    const c2 = await addComment(ctx, seed, 'late');
    const reply = await replyRow(ctx, seed, c2, openId);
    await step(ctx);
    expect(await outboxRow(ctx, reply)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    expect((await commentRow(ctx, c2)).delivery_state).toBe('superseded');
    expect(ctx.observed.requests).toHaveLength(0);
  });

  it('a reply written after its open died for an invalid payload is cancelled', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const openId = await invalidOpen(ctx, seed);
    await ctx.sender.tick();
    expect((await outboxRow(ctx, openId)).last_error).toMatch(/^invalid payload/);
    const c2 = await addComment(ctx, seed, 'late');
    const reply = await replyRow(ctx, seed, c2, openId);
    await step(ctx);
    expect(await outboxRow(ctx, reply)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    expect((await commentRow(ctx, c2)).delivery_state).toBe('superseded');
    expect(ctx.observed.requests).toHaveLength(0);
  });

  it('an invalid open cancels its pending reply and the reply comment in one tick', async () => {
    const ctx = setup();
    const seed = await seedBlock(ctx);
    const openId = await invalidOpen(ctx, seed);
    const c2 = await addComment(ctx, seed, 'more');
    const reply = await replyRow(ctx, seed, c2, openId);
    const close = await closeRow(ctx, seed, reply);
    await ctx.sender.tick();
    for (const id of [reply, close]) {
      expect(await outboxRow(ctx, id)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    }
    expect((await commentRow(ctx, c2)).delivery_state).toBe('superseded');
    expect(ctx.observed.requests).toHaveLength(0);
  });

  it('an uncertain open is delivered with maybeSent after its block clears', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    const reply = await enqueueReply(ctx, await addComment(ctx, seed, 'more'));
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'pending', uncertain: 1 });
    await unblock(ctx, seed);
    await step(ctx);
    expect((await outboxRow(ctx, openId)).state).toBe('done');
    expect(request(ctx, 1)).toMatchObject({ key: request(ctx, 0).key, maybeSent: true });
    expect(marked(ctx.fake, request(ctx, 0).key)).toBe(1);
    expect((await commentRow(ctx, seed.commentId)).delivery_state).toBe('delivered');
    await step(ctx);
    expect((await outboxRow(ctx, reply)).state).toBe('done');
  });

  it('recovers a reply posted before an uncertain open was registered', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx, { author: 'system', addressee: 'operator' });
    await scanTransaction(ctx.store, testConfig, (trx) =>
      trx
        .updateTable('block')
        .set({ type: 'needs_input' })
        .where('id', '=', seed.blockId)
        .execute(),
    );
    const openedAt = ctx.fake.platform.now().toISOString();
    const openId = await enqueueOpen(ctx, seed);
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'pending', uncertain: 1 });
    const visible = ctx.fake.platform.conversations()[0];
    if (visible === undefined) throw new Error('Expected visible uncertain open');
    ctx.fake.platform.advance(1000);
    await ctx.fake.platform.inject({
      kind: 'message',
      conversation: visible.ref,
      author: userIdSchema.parse('operator'),
      text: 'Answer during downtime',
    });
    await step(ctx);
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'done' });
    expect(
      await ctx.store.db
        .selectFrom('conversation')
        .select('created_at')
        .where('ref', '=', visible.ref)
        .executeTakeFirst(),
    ).toEqual({ created_at: openedAt });
    const config = configSchema.parse({
      projects: [
        {
          id: 'proj',
          tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
          repos: ['o/r'],
          operatorGithubLogin: 'operator',
          spurProjects: [{ name: 'web', role: 'worker' }],
        },
      ],
      operator: { slack: 'operator' },
      slack: SLACK_ON,
      digest: { tz: 'UTC' },
    });
    const inbound = createInbound({
      store: ctx.store,
      gateway: ctx.fake,
      config,
      clock: { now: () => ctx.fake.platform.now().getTime() },
    });
    await inbound.recover();
    expect(
      await ctx.store.db
        .selectFrom('comment')
        .select('text')
        .where('text', '=', 'Answer during downtime')
        .execute(),
    ).toHaveLength(1);
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select('state')
        .where('id', '=', seed.blockId)
        .executeTakeFirst(),
    ).toEqual({ state: 'unblocked' });
  });

  it('cancels a deferred close when its pending open is cancelled as stale', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      await trx
        .updateTable('block')
        .set({
          state: 'unblocked',
          outcome: 'done',
          unblocked_by: 'operator',
          unblocked_at: ctx.fake.platform.now().toISOString(),
        })
        .where('id', '=', seed.blockId)
        .execute();
      await enqueueConversationClose(trx, {
        blockId: seed.blockId,
        outcome: 'done',
        actor: 'operator',
        at: ctx.fake.platform.now(),
      });
    });
    const close = await ctx.store.db
      .selectFrom('outbox')
      .select('id')
      .where('kind', '=', 'conversation.close')
      .executeTakeFirstOrThrow();
    expect(await outboxRow(ctx, close.id)).toMatchObject({
      state: 'pending',
      parent_outbox_id: openId,
    });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    expect(await outboxRow(ctx, close.id)).toMatchObject({
      state: 'dead',
      last_error: 'superseded',
    });
    expect(ctx.fake.platform.messages()).toHaveLength(0);
  });

  it('delivers one deferred close after an uncertain open succeeds', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'pending', uncertain: 1 });
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      await trx
        .updateTable('block')
        .set({
          state: 'unblocked',
          outcome: 'done',
          unblocked_by: 'operator',
          unblocked_at: ctx.fake.platform.now().toISOString(),
        })
        .where('id', '=', seed.blockId)
        .execute();
      await enqueueConversationClose(trx, {
        blockId: seed.blockId,
        outcome: 'done',
        actor: 'operator',
        at: ctx.fake.platform.now(),
      });
    });
    const close = await ctx.store.db
      .selectFrom('outbox')
      .select('id')
      .where('kind', '=', 'conversation.close')
      .executeTakeFirstOrThrow();
    expect(await outboxRow(ctx, close.id)).toMatchObject({
      state: 'pending',
      parent_outbox_id: openId,
    });
    await step(ctx);
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'done' });
    await step(ctx);
    expect(await outboxRow(ctx, close.id)).toMatchObject({ state: 'done' });
    expect(ctx.fake.platform.conversations()).toMatchObject([{ done: true }]);
    expect(
      ctx.fake.platform
        .messages()
        .filter((message) => message.text.includes('resolved: done (operator)')),
    ).toHaveLength(1);
    expect(ctx.observed.requests.filter((request) => request.target.kind === 'close')).toHaveLength(
      1,
    );
  });

  it('suppresses a deferred close when an explicit close already targets the recovered thread', async () => {
    const ctx = setup('slack-like');
    const seed = await seedBlock(ctx);
    const openId = await enqueueOpen(ctx, seed);
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    const visible = ctx.fake.platform.conversations()[0];
    const root = ctx.fake.platform.messages()[0];
    if (visible === undefined || root === undefined) throw new Error('Expected uncertain root');
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      await trx
        .insertInto('conversation')
        .values({
          gateway: ctx.fake.kind,
          ref: visible.ref,
          space: 'orchestrators',
          task_id: seed.taskId,
          block_id: seed.blockId,
          purpose: 'block',
          state: 'open',
          root_message_ref: root.message,
          after_message_ref: null,
          created_at: ctx.fake.platform.now().toISOString(),
          closed_at: null,
        })
        .execute();
      await trx
        .updateTable('block')
        .set({
          state: 'unblocked',
          outcome: 'done',
          unblocked_by: 'operator',
          unblocked_at: ctx.fake.platform.now().toISOString(),
        })
        .where('id', '=', seed.blockId)
        .execute();
      await enqueueConversationClose(trx, {
        blockId: seed.blockId,
        outcome: 'done',
        actor: 'operator',
        at: ctx.fake.platform.now(),
      });
    });
    const closes = await ctx.store.db
      .selectFrom('outbox')
      .select(['id', 'payload'])
      .where('kind', '=', 'conversation.close')
      .execute();
    expect(closes).toHaveLength(2);
    const explicit = closes.find(
      (row) =>
        (JSON.parse(row.payload) as { targetConversation?: string }).targetConversation ===
        visible.ref,
    );
    const deferred = closes.find((row) => row.id !== explicit?.id);
    if (explicit === undefined || deferred === undefined)
      throw new Error('Expected both close rows');
    await step(ctx);
    expect(await outboxRow(ctx, openId)).toMatchObject({ state: 'done' });
    expect(await outboxRow(ctx, deferred.id)).toMatchObject({
      state: 'dead',
      last_error: 'superseded',
    });
    await step(ctx);
    expect(await outboxRow(ctx, explicit.id)).toMatchObject({ state: 'done' });
    expect(ctx.observed.requests.filter((request) => request.target.kind === 'close')).toHaveLength(
      1,
    );
    expect(ctx.fake.platform.conversations()).toMatchObject([{ done: true }]);
  });

  it('an uncertain feed line is delivered before its edit', async () => {
    const ctx = setup('slack-like');
    const line = await feedLine(ctx, 'o/r#7', 'item-1');
    ctx.fake.platform.timeoutNext({ visible: true });
    await ctx.sender.tick();
    expect(await outboxRow(ctx, line)).toMatchObject({ state: 'pending', uncertain: 1 });
    const edit = await feedEdit(ctx, 'o/r#7', 'item-1', line);
    await step(ctx);
    expect((await outboxRow(ctx, line)).state).toBe('done');
    expect(request(ctx, 1)).toMatchObject({ target: { kind: 'open' }, maybeSent: true });
    await step(ctx);
    expect((await outboxRow(ctx, edit)).state).toBe('done');
    expect(request(ctx, 2).target.kind).toBe('edit');
    expect(marked(ctx.fake, request(ctx, 0).key)).toBe(1);
  });

  it('cleared feed line is cancelled', async () => {
    const ctx = setup();
    const line = await feedLine(ctx, 'o/r#7', 'item-1');
    const edit = await feedEdit(ctx, 'o/r#7', 'item-1', line);
    await ctx.sender.tick();
    for (const id of [line, edit]) {
      expect(await outboxRow(ctx, id)).toMatchObject({ state: 'dead', last_error: 'superseded' });
    }
    expect(ctx.observed.requests).toHaveLength(0);
  });
});

describe('transport health', () => {
  it('a revoked token gives one health item', async () => {
    const ctx = setup();
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push(await enqueueOpen(ctx, await seedBlock(ctx)));
    const revoke = () => {
      ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    };
    revoke();
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    expect(await healthRows(ctx)).toEqual([
      expect.objectContaining({ space: 'orchestrators', reason: 'token_revoked' }),
    ]);
    for (let s = 1; s < 60; s++) await step(ctx);
    expect(ctx.observed.requests).toHaveLength(1);
    const rows = await Promise.all(ids.map((id) => outboxRow(ctx, id)));
    expect(rows.map((r) => r.state)).toEqual(['pending', 'pending', 'pending']);
    revoke();
    await step(ctx);
    expect(ctx.observed.requests).toHaveLength(2);
    expect(request(ctx, 1).key).toBe(rows[1]?.dedupe_key);
    expect(await healthRows(ctx)).toHaveLength(1);
  });

  it("restarts every row's retry window of a space when health is raised", async () => {
    const ctx = setup();
    const a = await enqueueOpen(ctx, await seedBlock(ctx));
    await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.rateLimitNext(40 * 60_000);
    await ctx.sender.tick();
    expect((await outboxRow(ctx, a)).first_attempt_at).not.toBeNull();
    const firstDeliveryAt = (await outboxRow(ctx, a)).first_delivery_at;
    expect(firstDeliveryAt).not.toBeNull();
    ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    await step(ctx);
    expect(await healthRows(ctx)).toHaveLength(1);
    expect((await outboxRow(ctx, a)).first_attempt_at).toBeNull();
    expect((await outboxRow(ctx, a)).first_delivery_at).toBe(firstDeliveryAt);
    // The space stays unhealthy past 30 min; the next probe delivers and clears it.
    await step(ctx, 35 * 60_000);
    expect(await healthRows(ctx)).toEqual([]);
    ctx.fake.platform.rateLimitNext(60_000);
    await step(ctx, 5 * 60_000);
    expect(ctx.observed.requests).toHaveLength(4);
    expect((await outboxRow(ctx, a)).state).toBe('pending');
    expect(request(ctx, 3).firstAttemptAt?.toISOString()).toBe(firstDeliveryAt);
  });

  it('keeps the probe clock across a restart', async () => {
    const ctx = setup();
    for (let i = 0; i < 2; i++) await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    const restarted = await restart(ctx);
    await restarted.sender.tick();
    for (let s = 1; s < 60; s++) await step(restarted);
    expect(ctx.observed.requests).toHaveLength(1);
    await step(restarted);
    expect(ctx.observed.requests).toHaveLength(2);
    expect(await healthRows(restarted)).toEqual([]);
  });

  it('starts the probe clock when the probe send starts, after a slow earlier send', async () => {
    const ctx = setup();
    const slow = slowOrchestrators(ctx, 70_000);
    // Every feed send times out; the fake produces the retry.
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      deliver(request) {
        if (request.target.kind === 'open' && request.target.space === 'feed') {
          ctx.fake.platform.timeoutNext({ visible: false });
        }
        return slow.gateway.deliver(request);
      },
    };
    const sender = createSender({
      config: testConfig,
      store: ctx.store,
      gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
    });
    const feedSends = () =>
      ctx.observed.requests.filter((r) => r.target.kind === 'open' && r.target.space === 'feed');
    await feedLine(ctx, 'o/r#7', 'item-1');
    await feedLine(ctx, 'o/r#7', 'item-2');
    ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    await ctx.sender.tick();
    expect(await healthRows(ctx)).toHaveLength(1);
    await enqueueOpen(ctx, await seedBlock(ctx));
    // The open takes 70 s, so the feed probe in the same tick starts 70 s after its claim.
    await step({ ...ctx, sender }, HEALTH_PROBE_MS);
    expect(feedSends()).toHaveLength(2);
    const probeStart = slow.starts.get('feed')?.at(-1) ?? 0;
    expect((await healthRows(ctx))[0]?.probe_at).toBe(new Date(probeStart).toISOString());
    const sinceProbe = ctx.fake.platform.now().getTime() - probeStart;
    await step({ ...ctx, sender }, HEALTH_PROBE_MS - 1 - sinceProbe);
    expect(feedSends()).toHaveLength(2);
    await step({ ...ctx, sender }, 1);
    expect(feedSends()).toHaveLength(3);
  });

  it('stamps the send clocks once the write lock is taken', async () => {
    const ctx = setup();
    await enqueueOpen(ctx, await seedBlock(ctx));
    const old = new Date(ctx.fake.platform.now().getTime() - 2 * HEALTH_PROBE_MS).toISOString();
    await ctx.store.db
      .insertInto('transport_health')
      .values({
        gateway: ctx.observed.gateway.kind,
        space: 'orchestrators',
        reason: 'token_revoked',
        since: old,
        probe_at: old,
      })
      .execute();
    let deliverAt = 0;
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      deliver(request) {
        deliverAt = ctx.fake.platform.now().getTime();
        return ctx.observed.gateway.deliver(request);
      },
    };
    // Another writer holds the lock: every transaction waits 3 s before it begins.
    const store: Store = {
      ...ctx.store,
      transaction: (fn) => {
        ctx.fake.platform.advance(3000);
        return scanTransaction(ctx.store, testConfig, fn);
      },
    };
    const sender = createSender({
      config: testConfig,
      store,
      gateway,
      spur: ctx.spur.spur,
      now: () => ctx.fake.platform.now(),
    });
    ctx.fake.platform.timeoutNext({ visible: false });
    await sender.tick();
    const at = new Date(deliverAt).toISOString();
    expect(await ctx.store.db.selectFrom('space_slot').select('sent_at').execute()).toEqual([
      { sent_at: at },
    ]);
    expect((await healthRows(ctx))[0]?.probe_at).toBe(at);
  });

  it('gateway down over 5 min raises health and suspends the retry window', async () => {
    const ctx = setup();
    const id = await enqueueOpen(ctx, await seedBlock(ctx));
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    ctx.fake.platform.timeoutNext({ visible: false });
    await step(ctx, 5 * 60_000 + 1000);
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['feed', 'down'],
      ['orchestrators', 'down'],
    ]);
    expect(await activeTransportItems(ctx)).toEqual([
      expect.objectContaining({ kind: 'transport_health', line_outbox_id: null, priority: 1 }),
    ]);
    // The probe's own send starts the probe clock: the row, due again in 1 s, waits.
    await step(ctx);
    expect(ctx.observed.requests).toHaveLength(1);
    for (let i = 0; i < 32; i++) {
      ctx.fake.platform.timeoutNext({ visible: false });
      await step(ctx, 60_000);
    }
    expect(ctx.observed.requests).toHaveLength(33);
    expect(await outboxRow(ctx, id)).toMatchObject({ state: 'pending', first_attempt_at: null });
    expect(await activeTransportItems(ctx)).toHaveLength(1);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
  });

  it('gateway down over 5 min with a reviews space raises health in all three spaces', async () => {
    const ctx = setup('slack-like', undefined, reviewsConfig);
    const seed = await seedBlock(ctx, { flow: 'reviews' });
    const item = await scanTransaction(ctx.store, reviewsConfig, (trx) =>
      raiseItem(trx, {
        itemKey: 'review-wait:health',
        kind: 'worker_not_reading',
        text: `review due on ${seed.key}`,
        url: '',
        taskId: seed.taskId,
        blockId: null,
        at: ctx.fake.platform.now(),
      }),
    );
    const line = item.line_outbox_id ?? 0;
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    ctx.fake.platform.timeoutNext({ visible: false });
    await step(ctx, 5 * 60_000 + 1000);
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['feed', 'down'],
      ['orchestrators', 'down'],
      ['reviews', 'down'],
    ]);
    expect(request(ctx, 0).target).toMatchObject({ kind: 'open', space: 'reviews' });
    expect(await outboxRow(ctx, line)).toMatchObject({ state: 'pending', first_attempt_at: null });
    const waiting = (await outboxRow(ctx, line)).next_at;
    const at = ctx.fake.platform.now().toISOString();
    expect(waiting > at).toBe(true);
    const gateway = ctx.observed.gateway.kind;
    expect(
      await scanTransaction(ctx.store, reviewsConfig, (trx) => retryTransport(trx, gateway, at)),
    ).toBe(3);
    expect((await outboxRow(ctx, line)).next_at).toBe(at);
  });

  it('up clears the down health and its item, then the next probe delivers', async () => {
    const ctx = setup();
    const id = await enqueueOpen(ctx, await seedBlock(ctx));
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    ctx.fake.platform.timeoutNext({ visible: false });
    await step(ctx, 5 * 60_000 + 1000);
    expect(await healthRows(ctx)).toHaveLength(2);
    await ctx.sender.recordConnection('up', ctx.fake.platform.now());
    expect(await healthRows(ctx)).toEqual([]);
    expect(await activeTransportItems(ctx)).toEqual([]);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(1);
    await step(ctx, HEALTH_PROBE_MS);
    expect((await outboxRow(ctx, id)).state).toBe('done');
    expect(marked(ctx.fake, request(ctx, 0).key)).toBe(1);
    expect(await healthRows(ctx)).toEqual([]);
  });

  it('raises one transport item per gateway and clears it with the last row', async () => {
    const ctx = setup();
    const revoke = () => {
      ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    };
    const open = await enqueueOpen(ctx, await seedBlock(ctx));
    revoke();
    await ctx.sender.tick();
    expect((await healthRows(ctx)).map((h) => h.space)).toEqual(['orchestrators']);
    expect(await activeTransportItems(ctx)).toEqual([
      expect.objectContaining({ kind: 'transport_health', line_outbox_id: null }),
    ]);
    await step(ctx, 30_000);
    const line = await feedLine(ctx, 'o/r#1', 'feed:1');
    revoke();
    await step(ctx);
    expect((await healthRows(ctx)).map((h) => h.space)).toEqual(['feed', 'orchestrators']);
    expect(await activeTransportItems(ctx)).toHaveLength(1);
    // The orchestrators probe delivers; the feed row still stands.
    await step(ctx, HEALTH_PROBE_MS - 31_000);
    expect((await outboxRow(ctx, open)).state).toBe('done');
    expect((await healthRows(ctx)).map((h) => h.space)).toEqual(['feed']);
    expect(await activeTransportItems(ctx)).toHaveLength(1);
    await step(ctx, 31_000);
    expect((await outboxRow(ctx, line)).state).toBe('done');
    expect(await healthRows(ctx)).toEqual([]);
    expect(await activeTransportItems(ctx)).toEqual([]);
    expect(await transportItems(ctx)).toEqual([
      expect.objectContaining({ cleared_at: expect.any(String) as unknown }),
    ]);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(1);
  });

  it('keeps a permanent-failure row and its item on up', async () => {
    const ctx = setup();
    const revoke = () => {
      ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    };
    await enqueueOpen(ctx, await seedBlock(ctx));
    revoke();
    await ctx.sender.tick();
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    revoke();
    await step(ctx, 5 * 60_000 + 1000);
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['feed', 'down'],
      ['orchestrators', 'token_revoked'],
    ]);
    expect(await activeTransportItems(ctx)).toHaveLength(1);
    await ctx.sender.recordConnection('up', ctx.fake.platform.now());
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['orchestrators', 'token_revoked'],
    ]);
    expect(await activeTransportItems(ctx)).toHaveLength(1);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(0);
  });

  it('keeps a permanent failure that lands on a socket-down row on up', async () => {
    const ctx = setup();
    await enqueueOpen(ctx, await seedBlock(ctx));
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    await step(ctx, 5 * 60_000 + 1000);
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['feed', 'down'],
      ['orchestrators', 'token_revoked'],
    ]);
    const promoted = await activeTransportItems(ctx);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]?.text).toMatch(
      /delivery down since \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(token_revoked\)$/,
    );
    await ctx.sender.recordConnection('up', ctx.fake.platform.now());
    expect((await healthRows(ctx)).map((h) => [h.space, h.reason])).toEqual([
      ['orchestrators', 'token_revoked'],
    ]);
    const kept = await activeTransportItems(ctx);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.id).toBe(promoted[0]?.id);
    expect(kept[0]?.text).toContain('(token_revoked)');
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(0);
  });

  it('keeps one transport item while the socket is down but delivery works', async () => {
    const ctx = setup();
    const open = await enqueueOpen(ctx, await seedBlock(ctx));
    const line = await feedLine(ctx, 'o/r#1', 'feed:1');
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    await step(ctx, 5 * 60_000 + 1000);
    expect((await outboxRow(ctx, open)).state).toBe('done');
    expect((await outboxRow(ctx, line)).state).toBe('done');
    expect(await healthRows(ctx)).toEqual([]);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(1);
    expect(await activeTransportItems(ctx)).toEqual([]);
    for (let i = 0; i < 10; i++) await step(ctx, HEALTH_PROBE_MS);
    expect(await healthRows(ctx)).toEqual([]);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(1);
    expect(await eventCount(ctx, 'from_you_cleared')).toBe(1);
    await ctx.sender.recordConnection('up', ctx.fake.platform.now());
    await ctx.sender.recordConnection('down', ctx.fake.platform.now());
    await step(ctx, 5 * 60_000 + 1000);
    expect((await healthRows(ctx)).map((h) => h.space)).toEqual(['feed', 'orchestrators']);
    expect(await eventCount(ctx, 'from_you_raised')).toBe(2);
    expect(await activeTransportItems(ctx)).toHaveLength(1);
  });

  it('retryTransport makes the next tick probe now', async () => {
    const ctx = setup();
    const open = await enqueueOpen(ctx, await seedBlock(ctx));
    ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    await step(ctx);
    expect(ctx.observed.requests).toHaveLength(1);
    const gateway = ctx.observed.gateway.kind;
    const armed = await scanTransaction(ctx.store, testConfig, (trx) =>
      retryTransport(trx, gateway, ctx.fake.platform.now().toISOString()),
    );
    expect(armed).toBe(1);
    await step(ctx);
    expect(ctx.observed.requests).toHaveLength(2);
    expect((await outboxRow(ctx, open)).state).toBe('done');
    expect(await healthRows(ctx)).toEqual([]);
    expect(await activeTransportItems(ctx)).toEqual([]);
    expect(
      await scanTransaction(ctx.store, testConfig, (trx) =>
        retryTransport(trx, gateway, ctx.fake.platform.now().toISOString()),
      ),
    ).toBe(0);
  });

  /** Each step runs 1 s after the previous one; `at` of a step is that time. */
  type ConnectionStep =
    | 'up'
    | 'down'
    | 'down behind a busy tick'
    | 'clock steps back'
    | 'token_revoked'
    | 'restart'
    | 'malformed record';

  it.each<[string, ConnectionStep[], 'read time' | null | number]>([
    ['never up', [], null],
    ['up in this run', ['up'], 'read time'],
    // The down write waits behind the tick's delivery; status must not.
    ['down while its write waits behind a busy tick', ['up', 'down behind a busy tick'], 1],
    ['down twice in one outage', ['up', 'down', 'down'], 1],
    ['up again after a drop', ['up', 'down', 'up'], 'read time'],
    ['up in an earlier run, not yet in this one', ['up', 'restart'], 0],
    ['down in an earlier run, not yet up in this one', ['up', 'down', 'restart'], 1],
    [
      'up after the clock stepped back past the daemon start',
      ['clock steps back', 'up'],
      'read time',
    ],
    ['up while a permanent-failure row makes it failing', ['up', 'token_revoked'], 'read time'],
    ['a malformed record from an earlier run', ['up', 'restart', 'malformed record'], null],
  ])('status reports the gateway lastGoodAt: %s', async (_name, steps, expected) => {
    let ctx = setup();
    const kind = ctx.observed.gateway.kind;
    const now = () => ctx.fake.platform.now();
    let startedAt = now().toISOString();
    // A held delivery keeps its tick running, so every later connection write queues behind it.
    let hold: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null =
      null;
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      async deliver(request) {
        if (hold !== null) {
          hold.entered.resolve();
          await hold.release.promise;
        }
        return ctx.observed.gateway.deliver(request);
      },
    };
    ctx.sender = createSender({
      store: ctx.store,
      config: testConfig,
      gateway,
      spur: ctx.spur.spur,
      now,
    });
    const queued: Promise<void>[] = [];
    const at: string[] = [];
    for (const step of steps) {
      ctx.fake.platform.advance(1000);
      at.push(now().toISOString());
      switch (step) {
        case 'up':
        case 'down':
          await ctx.sender.recordConnection(step, now());
          break;
        case 'down behind a busy tick':
          hold = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
          await enqueueOpen(ctx, await seedBlock(ctx));
          queued.push(ctx.sender.tick());
          await hold.entered.promise;
          queued.push(ctx.sender.recordConnection('down', now()));
          break;
        case 'clock steps back':
          ctx.fake.platform.advance(-60 * 60_000);
          break;
        case 'token_revoked':
          await enqueueOpen(ctx, await seedBlock(ctx));
          ctx.fake.platform.failNextPermanently({ scope: 'transport', reason: 'token_revoked' });
          await ctx.sender.tick();
          break;
        case 'restart':
          ctx = await restart(ctx);
          startedAt = now().toISOString();
          break;
        case 'malformed record':
          await ctx.store.db
            .updateTable('meta')
            .set({ value: '{"state":"up"}' })
            .where('key', '=', `transport_connection:${kind}`)
            .execute();
          break;
      }
    }
    ctx.fake.platform.advance(1000);
    const readAt = now().toISOString();
    const status = await getStatus({
      store: ctx.store,
      config: testConfig,
      clock: { now: () => now().getTime() },
      completeSince: new Map(),
      gateways: [kind],
      daemon: { version: 'test', startedAt, lastDispatchAt: null },
      liveConnections: ctx.sender.liveConnections(),
    });
    hold?.release.resolve();
    await Promise.all(queued);
    const row = status.services.find((service) => service.service === kind);
    expect(row?.lastGoodAt).toBe(
      expected === 'read time' ? readAt : expected === null ? null : at[expected],
    );
    if (steps.includes('token_revoked'))
      expect(row).toMatchObject({ state: 'failing', reason: 'token_revoked' });
  });
});
