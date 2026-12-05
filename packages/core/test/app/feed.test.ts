import { scanTransaction } from '../../src/app/secrets.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeGateway } from '@spur-board/gateway-testkit';
import { configSchema, type Config, type Gateway } from '@spur-board/contracts';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { createSender, enqueueConversationOpen, openStore, type Store } from '../../src/index.ts';
import { clearItem, raiseItem, resolvedFeedBody } from '../../src/app/feed.ts';
import type { RaiseItemInput } from '../../src/app/item-raise.ts';
import {
  EXTERNAL_QUIET_ACTION,
  ITEM_POLICY,
  RECONCILED_KINDS,
  isItemKind,
  type ItemKind,
} from '../../src/domain/fromYou.ts';
import { observeGateway } from '../support/observe.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { slackOffConfig, testConfig } from '../support/config.ts';

const AT = new Date('2026-11-03T10:00:00.000Z');
const KEY = 'o/r#101';
const URL = 'https://github.com/o/r/issues/101';
const stores: Store[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function setup(config: Config = testConfig) {
  const file = join(mkdtempSync(join(tmpdir(), 'core-feed-')), 'board.db');
  const store = openStore(file);
  stores.push(store);
  await scanTransaction(store, testConfig, (trx) =>
    trx
      .insertInto('task')
      .values({
        ...sampleRows.task,
        key: KEY,
        project: 'proj',
        membership: 'active',
        archive_reason: null,
      })
      .execute(),
  );
  const fake = createFakeGateway({ profile: 'slack-like' });
  const observed = observeGateway(fake, file);
  const sender = createSender({
    config,
    store,
    gateway: observed.gateway,
    spur: { send: () => Promise.resolve() },
    now: () => AT,
    spaceIntervalMs: 0,
  });
  return { store, file, fake, observed, sender };
}

const TEXT = 'worker worker-1 is not reading block B1 on o/r#101';

async function raise(
  store: Store,
  kind: ItemKind = 'worker_not_reading',
  itemKey = 'worker:B1',
  text = TEXT,
) {
  return scanTransaction(store, testConfig, (trx) =>
    raiseItem(trx, {
      itemKey,
      kind,
      text,
      url: URL,
      taskId: 1,
      blockId: null,
      at: AT,
    }),
  );
}

describe('operator item feed', () => {
  it('writes one linked line with actions and edits it to cleared', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store);
    expect(await raise(ctx.store)).toMatchObject({ id: item.id, raise_no: 1 });
    await ctx.sender.tick();
    expect(ctx.observed.requests).toHaveLength(1);
    expect(ctx.observed.requests[0]).toMatchObject({
      target: { kind: 'open', space: 'feed' },
      actions: [
        { id: `item:${String(item.id)}:retry`, label: 'Retry' },
        { id: `item:${String(item.id)}:close`, label: 'Close' },
      ],
    });
    expect(ctx.observed.requests[0]?.body).toContainEqual({
      kind: 'paragraph',
      children: [{ kind: 'link', url: URL, text: KEY }],
    });
    expect(JSON.stringify(ctx.observed.requests[0]?.body)).not.toContain('mention');
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    await ctx.sender.tick();
    expect(ctx.observed.requests[1]).toMatchObject({ target: { kind: 'edit' } });
    expect(ctx.observed.requests[1]?.body).toEqual([
      { kind: 'paragraph', children: [{ kind: 'link', url: URL, text: KEY }] },
      { kind: 'quote', children: [{ kind: 'strike', text: TEXT }] },
      { kind: 'paragraph', children: [{ kind: 'text', text: '✓ Resolved: condition ended' }] },
    ]);
    expect(ctx.observed.requests[1]?.actions).toBeUndefined();
    expect(ctx.observed.violations).toEqual([]);
  });

  it.each([
    ['UTC', '10:00'],
    ['Europe/Berlin', '11:00'],
  ])('names the operator and the time in %s when the operator closes it', async (tz, time) => {
    const ctx = await setup({ ...testConfig, digest: { ...testConfig.digest, tz } });
    const item = await raise(ctx.store);
    await ctx.sender.tick();
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT, 'operator'));
    await ctx.sender.tick();
    expect(ctx.observed.requests[1]?.body.at(-1)).toEqual({
      kind: 'paragraph',
      children: [
        { kind: 'text', text: '✓ Resolved by ' },
        { kind: 'mention', user: 'operator' },
        { kind: 'text', text: ` at ${time}` },
      ],
    });
  });

  it.each<ItemKind>(['worker_not_reading', 'board_observation'])(
    'edits a cleared %s line to the same resolved shape',
    async (kind) => {
      const ctx = await setup();
      const item = await raise(ctx.store, kind, `${kind}:1`);
      await ctx.sender.tick();
      await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
      await ctx.sender.tick();
      expect(ctx.observed.requests[1]).toMatchObject({ target: { kind: 'edit' } });
      expect(ctx.observed.requests[1]?.body).toEqual([
        { kind: 'paragraph', children: [{ kind: 'link', url: URL, text: KEY }] },
        { kind: 'quote', children: [{ kind: 'strike', text: TEXT }] },
        { kind: 'paragraph', children: [{ kind: 'text', text: '✓ Resolved: condition ended' }] },
      ]);
      expect(ctx.observed.requests[1]?.actions).toBeUndefined();
    },
  );

  it('ends an external-quiet line and its edit with the inbox action, other lines unchanged', async () => {
    const ctx = await setup();
    const quiet = await raise(ctx.store, 'board_observation', 'external-quiet:1:1');
    const other = await raise(ctx.store, 'board_observation', 'table:1');
    await ctx.sender.tick();
    await ctx.sender.tick();
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      await clearItem(trx, quiet.id, AT);
      await clearItem(trx, other.id, AT);
    });
    await ctx.sender.tick();
    await ctx.sender.tick();
    const lined = `${TEXT}: ${EXTERNAL_QUIET_ACTION}`;
    const texts = ctx.observed.requests.map((request) => JSON.stringify(request.body));
    expect(texts).toHaveLength(4);
    const [quietLine, otherLine, quietEdit, otherEdit] = texts;
    expect(quietLine?.split(EXTERNAL_QUIET_ACTION)).toHaveLength(2);
    expect(quietLine).toContain(JSON.stringify(lined).slice(1, -1));
    expect(otherLine).not.toContain(EXTERNAL_QUIET_ACTION);
    expect(otherLine).toContain(JSON.stringify(TEXT).slice(1, -1));
    expect(ctx.observed.requests[2]?.body).toContainEqual({
      kind: 'quote',
      children: [{ kind: 'strike', text: lined }],
    });
    expect(quietEdit?.split(EXTERNAL_QUIET_ACTION)).toHaveLength(2);
    expect(ctx.observed.requests[3]?.body).toEqual([
      { kind: 'paragraph', children: [{ kind: 'link', url: URL, text: KEY }] },
      { kind: 'quote', children: [{ kind: 'strike', text: TEXT }] },
      { kind: 'paragraph', children: [{ kind: 'text', text: '✓ Resolved: condition ended' }] },
    ]);
    expect(otherEdit).not.toContain(EXTERNAL_QUIET_ACTION);
    const stored = await ctx.store.db
      .selectFrom('operator_item')
      .select('text')
      .where('id', '=', quiet.id)
      .executeTakeFirstOrThrow();
    expect(stored.text).toBe(TEXT);
  });

  it('caps a long external-quiet summary with its action in the edit', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store, 'board_observation', 'external-quiet:2:1', 'x'.repeat(490));
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    const edit = await ctx.store.db
      .selectFrom('outbox')
      .select('payload')
      .where('kind', '=', 'feed.line.edit')
      .executeTakeFirstOrThrow();
    const { text } = JSON.parse(edit.payload) as { text: string };
    expect(Array.from(text)).toHaveLength(500);
    expect(text.endsWith('…')).toBe(true);
  });

  it('caps a long summary in the edit so it stays one part', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store, 'worker_not_reading', 'worker:long', 'x'.repeat(3000));
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    const edit = await ctx.store.db
      .selectFrom('outbox')
      .select('payload')
      .where('kind', '=', 'feed.line.edit')
      .executeTakeFirstOrThrow();
    const { text } = JSON.parse(edit.payload) as { text: string };
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.endsWith('…')).toBe(true);
  });

  it('names the agent session and the time when an agent closes it', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store);
    await ctx.sender.tick();
    await scanTransaction(ctx.store, testConfig, (trx) =>
      clearItem(trx, item.id, AT, 'agent:proj/worker-1'),
    );
    await ctx.sender.tick();
    expect(ctx.observed.requests[1]?.body.at(-1)).toEqual({
      kind: 'paragraph',
      children: [
        { kind: 'text', text: '✓ Resolved by ' },
        { kind: 'text', text: 'proj/worker-1' },
        { kind: 'text', text: ' at 10:00' },
      ],
    });
  });

  it('mentions the operator when a session of an operator-role project closes it', async () => {
    const config = configSchema.parse({
      ...testConfig,
      projects: testConfig.projects.map((project) => ({
        ...project,
        spurProjects: [...project.spurProjects, { name: 'ops', role: 'operator' }],
      })),
    });
    const ctx = await setup(config);
    const item = await raise(ctx.store);
    await ctx.sender.tick();
    await scanTransaction(ctx.store, testConfig, (trx) =>
      clearItem(trx, item.id, AT, 'agent:ops/op-1'),
    );
    await ctx.sender.tick();
    expect(ctx.observed.requests[1]?.body.at(-1)).toEqual({
      kind: 'paragraph',
      children: [
        { kind: 'text', text: '✓ Resolved by ' },
        { kind: 'mention', user: 'operator' },
        { kind: 'text', text: ' at 10:00' },
      ],
    });
  });

  /** Board-wide operator ops is the curator of proj and the operator of side. */
  const curatorElsewhere = () => {
    const [proj] = testConfig.projects;
    if (proj === undefined) throw new Error('Missing project');
    return configSchema.parse({
      ...testConfig,
      projects: [
        { ...proj, spurProjects: [...proj.spurProjects, { name: 'ops', role: 'curator' }] },
        { ...proj, id: 'side', tracker: { ...proj.tracker, repo: 'x/y' }, repos: ['x/y'] },
      ],
      spurProjects: [{ name: 'ops', role: 'operator' }],
    });
  };
  const resolvedBy = (who: { kind: 'text'; text: string } | { kind: 'mention'; user: string }) => ({
    kind: 'paragraph',
    children: [{ kind: 'text', text: '✓ Resolved by ' }, who, { kind: 'text', text: ' at 10:00' }],
  });

  it('names the board-wide operator by session where it is curator, else mentions the operator', async () => {
    const config = curatorElsewhere();
    const ctx = await setup(config);
    await scanTransaction(ctx.store, config, (trx) =>
      trx
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id: 2,
          key: 'x/y#202',
          project: 'side',
          membership: 'active',
          archive_reason: null,
        })
        .execute(),
    );
    const own = await raise(ctx.store);
    await ctx.sender.tick();
    await scanTransaction(ctx.store, config, (trx) => clearItem(trx, own.id, AT, 'agent:ops/op-1'));
    await ctx.sender.tick();
    expect(ctx.observed.requests[1]?.body.at(-1)).toEqual(
      resolvedBy({ kind: 'text', text: 'ops/op-1' }),
    );

    const side = await scanTransaction(ctx.store, config, (trx) =>
      raiseItem(trx, {
        itemKey: 'worker:B2',
        kind: 'worker_not_reading',
        text: TEXT,
        url: URL,
        taskId: 2,
        blockId: null,
        at: AT,
      }),
    );
    await ctx.sender.tick();
    await scanTransaction(ctx.store, config, (trx) =>
      clearItem(trx, side.id, AT, 'agent:ops/op-1'),
    );
    await ctx.sender.tick();
    expect(ctx.observed.requests[3]?.body.at(-1)).toEqual(
      resolvedBy({ kind: 'mention', user: 'operator' }),
    );
  });

  it('keeps the project-less operator rule for a resolved row without a project', () => {
    const body = resolvedFeedBody(
      {
        key: KEY,
        text: 'done',
        persona: { name: 'web', role: 'worker' },
        itemKey: 'worker:1',
        resolved: { by: 'agent:ops/op-1', at: AT.toISOString() },
      },
      curatorElsewhere(),
    );
    expect(body.at(-1)).toEqual(resolvedBy({ kind: 'mention', user: 'operator' }));
  });

  it('names the operator in plain text when operator.slack is unset', () => {
    const body = resolvedFeedBody(
      {
        key: KEY,
        text: 'done',
        persona: { name: 'web', role: 'worker' },
        itemKey: 'worker:1',
        resolved: { by: 'operator', at: AT.toISOString() },
      },
      slackOffConfig,
    );
    expect(body.at(-1)).toEqual({
      kind: 'paragraph',
      children: [
        { kind: 'text', text: '✓ Resolved by ' },
        { kind: 'text', text: 'operator' },
        { kind: 'text', text: ' at 10:00' },
      ],
    });
  });

  it('caps a long summary by code points so an emoji at the cut stays whole', async () => {
    const ctx = await setup();
    const long = `${'x'.repeat(498)}😀${'y'.repeat(100)}`;
    const item = await raise(ctx.store, 'worker_not_reading', 'worker:emoji', long);
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    const edit = await ctx.store.db
      .selectFrom('outbox')
      .select('payload')
      .where('kind', '=', 'feed.line.edit')
      .executeTakeFirstOrThrow();
    const { text } = JSON.parse(edit.payload) as { text: string };
    expect(text).toBe(`${'x'.repeat(498)}😀…`);
  });

  it('cancels a line cleared before delivery and does not duplicate after restart', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store);
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    await ctx.sender.tick();
    expect(ctx.observed.requests).toEqual([]);
    const rows = await ctx.store.db.selectFrom('outbox').select(['kind', 'state']).execute();
    expect(rows).toEqual([
      { kind: 'feed.line', state: 'dead' },
      { kind: 'feed.line.edit', state: 'dead' },
    ]);

    const second = await raise(ctx.store, 'board_observation', 'review:1');
    await ctx.sender.tick();
    await ctx.store.close();
    const reopened = openStore(ctx.file);
    stores.push(reopened);
    expect(await raise(reopened, 'board_observation', 'review:1')).toMatchObject({
      id: second.id,
      raise_no: 1,
    });
    const resumed = createSender({
      config: testConfig,
      store: reopened,
      gateway: ctx.observed.gateway,
      spur: { send: () => Promise.resolve() },
      now: () => AT,
      spaceIntervalMs: 0,
    });
    await resumed.recover();
    await resumed.tick();
    expect(ctx.observed.requests).toHaveLength(1);
  });

  it.each<[string, ItemKind, string, string[]]>([
    ['a doorbell kind', 'worker_not_reading', 'worker_not_reading:block:1', ['retry', 'close']],
    ['an inbound failure', 'inbound_failure', 'inbound:failure:x', ['retry', 'close']],
    ['a blocked post', 'post_blocked', 'secret-post:abc', ['close']],
    ['another observation', 'board_observation', 'block:1', ['close']],
    ['an inbound gap', 'inbound_gap', 'inbound:gap:x', ['close']],
    ['an ended worker', 'worker_ended', 'ended-turn:1:w', ['close']],
    ['a token request', 'token_request', 'token:1', ['approve', 'deny', 'close']],
  ])('gives %s line its item buttons', async (_name, kind, itemKey, verbs) => {
    const ctx = await setup();
    const item = await raise(ctx.store, kind, itemKey);
    const line = await ctx.store.db
      .selectFrom('outbox')
      .select('payload')
      .where('kind', '=', 'feed.line')
      .executeTakeFirstOrThrow();
    const actions = (JSON.parse(line.payload) as { actions: { id: string }[] }).actions;
    expect(actions.map((action) => action.id)).toEqual(
      verbs.map((verb) =>
        verb === 'approve' || verb === 'deny'
          ? `token:${String(item.id)}:${verb}`
          : `item:${String(item.id)}:${verb}`,
      ),
    );
  });

  it.each<ItemKind>(['post_failed', 'answer_undelivered', 'transport_health'])(
    'does not enqueue a feed line for %s',
    async (kind) => {
      const ctx = await setup();
      await raise(ctx.store, kind, `failure:${kind}`);
      expect(await ctx.store.db.selectFrom('outbox').select('id').execute()).toEqual([]);
    },
  );

  it('gives every item kind a policy', () => {
    expectTypeOf<keyof typeof ITEM_POLICY>().toEqualTypeOf<ItemKind>();
    expectTypeOf<RaiseItemInput['kind']>().toEqualTypeOf<ItemKind>();
    expect(RECONCILED_KINDS).toEqual([
      'post_failed',
      'board_observation',
      'worker_ended',
      'anomaly',
      'conversation_waiting',
    ]);
    expect(Object.keys(ITEM_POLICY).every(isItemKind)).toBe(true);
    expect(isItemKind('manual')).toBe(false);
    expect(isItemKind('toString')).toBe(false);
  });

  it('cancels a claimed line when its item clears before send start', async () => {
    const ctx = await setup();
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      const block = await trx
        .insertInto('block')
        .values({
          task_id: 1,
          type: 'needs_input',
          reason: 'Choose a version',
          author: 'agent:proj/worker-1',
          addressee_role: 'operator',
          target_column: null,
          state: 'open',
          outcome: null,
          outcome_reason: null,
          repeat_of: null,
          unblocked_by: null,
          unblocked_at: null,
          created_at: AT.toISOString(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await enqueueConversationOpen(trx, {
        blockId: block.id,
        commentId: null,
        persona: { name: 'worker', role: 'worker' },
        at: AT,
      });
    });
    const item = await raise(ctx.store);
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const arrived = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway: Gateway = {
      ...ctx.observed.gateway,
      async deliver(request) {
        if (request.target.kind === 'open' && request.target.space === 'orchestrators') {
          entered();
          await held;
        }
        return ctx.observed.gateway.deliver(request);
      },
    };
    const sender = createSender({
      config: testConfig,
      store: ctx.store,
      gateway,
      spur: { send: () => Promise.resolve() },
      now: () => AT,
      spaceIntervalMs: 0,
    });
    const tick = sender.tick();
    await arrived;
    await scanTransaction(ctx.store, testConfig, (trx) => clearItem(trx, item.id, AT));
    release();
    await tick;
    expect(ctx.observed.requests).toHaveLength(1);
    expect(ctx.observed.requests[0]?.target).toMatchObject({
      kind: 'open',
      space: 'orchestrators',
    });
    expect(
      await ctx.store.db
        .selectFrom('outbox')
        .select(['kind', 'state'])
        .where('kind', 'in', ['feed.line', 'feed.line.edit'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { kind: 'feed.line', state: 'dead' },
      { kind: 'feed.line.edit', state: 'dead' },
    ]);
  });

  it('recovers an uncertain line and then edits it after the item clears', async () => {
    const ctx = await setup();
    const item = await raise(ctx.store);
    await scanTransaction(ctx.store, testConfig, async (trx) => {
      await trx
        .updateTable('outbox')
        .set({ uncertain: 1 })
        .where('id', '=', item.line_outbox_id)
        .execute();
      await clearItem(trx, item.id, AT);
    });
    await ctx.sender.tick();
    await ctx.sender.tick();
    expect(ctx.observed.requests.map((request) => request.target.kind)).toEqual(['open', 'edit']);
    expect(ctx.observed.requests[0]?.maybeSent).toBe(true);
  });
});
