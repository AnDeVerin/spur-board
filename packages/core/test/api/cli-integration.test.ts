import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OPERATIONS,
  configSchema,
  errorEnvelopeSchema,
  formatDurationExact,
  roleCanUseOperation,
} from '@spur-board/contracts';
import { inboxOperatorOutputSchema, statusOutputSchema } from '@spur-board/contracts/browser';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../../../cli/src/cli.ts';
import {
  createApiServer,
  createApply,
  createBlockMutations,
  createObservationCore,
  createOperationRegistry,
  listenApiServer,
  openStore,
  tokenRevokeMutation,
  verifyOperatorToken,
  type Query,
} from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { decideTokenInTransaction } from '../../src/app/tokens.ts';
import { resolvedFeedBody } from '../../src/app/feed.ts';
import type { FeedEditPayload } from '../../src/app/outbox.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { SLACK_ON, slackOffConfig } from '../support/config.ts';
import { openTempStore } from '../support/store.ts';

function capture() {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    isTTY: false,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  return {
    io,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe('CLI against the real HTTP API', () => {
  it('shows the latest Spur timeout in status and keeps the operator item identity and dismissal', async () => {
    const { store } = openTempStore('board-api-spur-timeout-');
    let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
    const config = slackOffConfig;
    let now = Date.parse('2026-11-04T08:00:00.000Z');
    const clock = { now: () => now };
    const core = createObservationCore({ store, config, clock });
    const complete = () => {
      const at = new Date(now).toISOString();
      return core.observe('spur', {
        batch: { source: 'spur', observedAt: at, complete: true, items: [], entities: [] },
        effectiveComplete: true,
        state: { lastCompleteAt: at, gone: [] },
        outcomes: [],
      });
    };
    const timeout = async (
      elapsed: number,
      route = 'sessions/transitions page 1',
      limit = 15_000,
    ) => {
      now += 60_000;
      const message = `${route} timed out after ${formatDurationExact(elapsed)} (timeout ${formatDurationExact(limit)})`;
      await core.reportSourceState('spur', {
        blind: { reason: 'stale', message },
        failure: { code: 'spur_request_timeout', message },
        gone: [],
      });
      return message;
    };

    try {
      app = await createApiServer({
        store,
        config,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: () => Promise.resolve(null),
        verifyToken: (token) =>
          Promise.resolve(token === 'local-test-token' ? { name: 'local' } : null),
        registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
        logRequest: () => {},
      });
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const clientConfig = {
        address: new URL(`http://127.0.0.1:${String(address.port)}`),
        session: undefined,
        token: 'local-test-token',
        connectTimeoutMs: 2_000,
        responseTimeoutMs: 2_000,
      };
      const call = async (args: string[], isTTY = false) => {
        const output = capture();
        output.io.isTTY = isTTY;
        expect(await runCli(args, { clientConfig, io: output.io }), output.stderr).toBe(0);
        return output.stdout;
      };
      const status = async () =>
        statusOutputSchema
          .parse(JSON.parse(await call(['status', '--json'])))
          .sources.find((source) => source.source === 'spur');
      const inbox = async () =>
        inboxOperatorOutputSchema.parse(JSON.parse(await call(['inbox', 'operator', '--json'])));

      const message = await timeout(15_128);
      expect(await status()).toMatchObject({ blindReason: 'stale', message });
      expect(await status()).not.toHaveProperty('failure');
      expect(await call(['status'], true)).toContain(message);
      const action = 'check tracked session count and host load';
      const heading = 'Spur answered slower than the timeout';
      const item = (await inbox()).items[0];
      if (item === undefined) throw new Error('Expected a Spur source item.');
      expect(item).toMatchObject({ text: `${heading} (${message}): ${action}`, action });

      const updated = await timeout(15_259);
      expect((await inbox()).items).toEqual([
        { ...item, text: `${heading} (${updated}): ${action}` },
      ]);
      await call(['item', 'close', item.id, '--json']);
      await timeout(5_320, 'sessions/<id>', 5_000);
      expect((await inbox()).items).toEqual([]);

      await complete();
      expect(await status()).toMatchObject({ blindReason: null, message: null });
      expect((await inbox()).items).toEqual([]);
      await timeout(15_460);
      expect((await inbox()).items).toEqual([]);

      const generic = 'No complete observation in 3 poll intervals';
      await core.reportSourceState('spur', {
        blind: { reason: 'stale', message: generic },
        gone: [],
      });
      const ordinary = (await inbox()).items[0];
      expect(ordinary).toMatchObject({
        text: `Spur unreachable (${generic}): check the Spur daemon`,
        action: 'check the Spur daemon',
      });
      expect(ordinary?.id).not.toBe(item.id);
      await complete();
      expect((await inbox()).items).toEqual([]);
    } finally {
      await app?.close();
      await store.close();
    }
  });

  it.each([
    { caller: 'the operator token', session: undefined, token: 'local-test-token', by: 'operator' },
    { caller: 'an operator-role session', session: 'op-1', token: undefined, by: 'agent:ops/op-1' },
  ] as const)('answers a question whose gateway post was blocked with $caller', async (caller) => {
    const home = mkdtempSync(join(tmpdir(), 'board-api-secret-answer-'));
    const store = openStore(join(home, 'board.db'));
    let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
    try {
      const config = configSchema.parse({
        projects: [
          {
            id: 'proj',
            tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
            repos: ['o/r'],
            operatorGithubLogin: 'operator',
            spurProjects: [
              { name: 'web', role: 'worker' },
              { name: 'ops', role: 'operator' },
            ],
            columns: [
              { id: 'todo', orchestrator: 'none' },
              { id: 'ready-for-dev', orchestrator: 'none' },
              { id: 'dev', orchestrator: 'none' },
              { id: 'review', orchestrator: 'none' },
              { id: 'qa', orchestrator: 'none' },
              { id: 'ready-to-merge', orchestrator: 'none' },
              { id: 'done', orchestrator: 'none' },
            ],
          },
        ],
        operator: { slack: 'operator' },
        slack: SLACK_ON,
        digest: { tz: 'UTC' },
      });
      const clock = { now: () => Date.parse('2026-11-04T08:00:00.000Z') };
      await store.transaction((trx) =>
        trx
          .insertInto('task')
          .values({
            ...sampleRows.task,
            key: 'o/r#101',
            project: 'proj',
            column: 'qa',
            membership: 'active',
            archive_reason: null,
          })
          .execute()
          .then(() => undefined),
      );
      const apply = createApply({ store, clock, config });
      const blocked = await apply(
        createBlockMutations(config).ask,
        { task: 'o/r#101', text: ['xoxb', '123', 'abc'].join('-') },
        'agent:web/worker-1',
        'blocked-question',
      );
      expect(await store.db.selectFrom('outbox').select('kind').execute()).toEqual([
        { kind: 'feed.line' },
      ]);
      const blockedItem = await store.db
        .selectFrom('operator_item')
        .select(['id', 'line_outbox_id', 'cleared_at', 'text'])
        .where('kind', '=', 'post_blocked')
        .executeTakeFirstOrThrow();
      expect(blockedItem.cleared_at).toBeNull();
      app = await createApiServer({
        store,
        config,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: (id) =>
          Promise.resolve(id === 'op-1' ? { project: 'ops', status: 'running' as const } : null),
        verifyToken: (token) =>
          Promise.resolve(token === 'local-test-token' ? { name: 'local' } : null),
        registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
        logRequest: () => {},
      });
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const io = capture();
      expect(
        await runCli(['answer', blocked.block.id, 'Handled locally.', '--json'], {
          clientConfig: {
            address: new URL(`http://127.0.0.1:${String(address.port)}`),
            session: caller.session,
            token: caller.token,
            connectTimeoutMs: 2_000,
            responseTimeoutMs: 2_000,
          },
          io: io.io,
        }),
      ).toBe(0);
      expect(JSON.parse(io.stdout)).toMatchObject({ block: { state: 'unblocked' } });
      expect(
        await store.db.selectFrom('block').select('state').where('id', '=', 1).executeTakeFirst(),
      ).toEqual({ state: 'unblocked' });
      expect(
        await store.db
          .selectFrom('operator_item')
          .select('cleared_at')
          .where('id', '=', blockedItem.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ cleared_at: new Date(clock.now()).toISOString() });
      const edits = await store.db
        .selectFrom('outbox')
        .select(['parent_outbox_id', 'payload'])
        .where('kind', '=', 'feed.line.edit')
        .execute();
      expect(edits).toHaveLength(1);
      expect(edits[0]?.parent_outbox_id).toBe(blockedItem.line_outbox_id);
      const payload = JSON.parse(edits[0]?.payload ?? '{}') as FeedEditPayload;
      expect(payload).toMatchObject({
        text: blockedItem.text,
        resolved: { by: caller.by, at: new Date(clock.now()).toISOString() },
      });
      if (payload.resolved === undefined) throw new Error('Expected a resolved edit.');
      expect(resolvedFeedBody({ ...payload, resolved: payload.resolved }, config).at(-1)).toEqual({
        kind: 'paragraph',
        children: [
          { kind: 'text', text: '✓ Resolved by ' },
          { kind: 'mention', user: 'operator' },
          { kind: 'text', text: ' at 08:00' },
        ],
      });
    } finally {
      try {
        await app?.close();
      } finally {
        await store.close();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('routes a worker question to a curator session that reads and answers it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'board-api-curator-'));
    const store = openStore(join(home, 'board.db'));
    let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
    try {
      const config = configSchema.parse({
        projects: [
          {
            id: 'proj',
            tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
            repos: ['o/r'],
            operatorGithubLogin: 'operator',
            spurProjects: [
              { name: 'web', role: 'worker' },
              { name: 'cur', role: 'curator' },
            ],
          },
        ],
        operator: { slack: 'operator' },
        slack: SLACK_ON,
        digest: { tz: 'UTC' },
      });
      const clock = { now: () => Date.parse('2026-11-04T08:00:00.000Z') };
      await store.transaction(async (trx) => {
        await trx
          .insertInto('task')
          .values({
            ...sampleRows.task,
            key: 'o/r#101',
            project: 'proj',
            column: 'dev',
            membership: 'active',
            archive_reason: null,
          })
          .execute();
      });
      app = await createApiServer({
        store,
        config,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: (id) =>
          Promise.resolve({
            project: id.startsWith('cur-') ? 'cur' : 'web',
            status: 'running',
          }),
        verifyToken: (token) =>
          Promise.resolve(token === 'operator-token' ? { name: 'cli-test' } : null),
        registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
        logRequest: () => {},
      });
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const clientConfig = (session: string) => ({
        address: new URL(`http://127.0.0.1:${String(address.port)}`),
        session,
        token: undefined,
        connectTimeoutMs: 2_000,
        responseTimeoutMs: 2_000,
      });

      const asked = capture();
      expect(
        await runCli(['ask', 'o/r#101', 'Which version?', '--json'], {
          clientConfig: clientConfig('worker-1'),
          io: asked.io,
        }),
      ).toBe(0);
      expect(JSON.parse(asked.stdout)).toMatchObject({
        block: { id: 'B1', addressee: 'curator', state: 'open' },
      });

      const inbox = capture();
      expect(
        await runCli(['inbox', '--json'], { clientConfig: clientConfig('cur-1'), io: inbox.io }),
      ).toBe(0);
      expect(JSON.parse(inbox.stdout)).toMatchObject({
        blocks: [{ id: 'B1', addressee: 'curator' }],
      });

      const acked = capture();
      expect(
        await runCli(['inbox', 'ack', 'B1', '--json'], {
          clientConfig: clientConfig('cur-1'),
          io: acked.io,
        }),
      ).toBe(0);
      expect(
        await store.db.selectFrom('notification').select(['kind', 'role', 'acked_at']).execute(),
      ).toEqual([
        { kind: 'block', role: 'curator', acked_at: new Date(clock.now()).toISOString() },
      ]);

      const answered = capture();
      expect(
        await runCli(['answer', 'B1', 'Use v2.', '--json'], {
          clientConfig: clientConfig('cur-1'),
          io: answered.io,
        }),
      ).toBe(0);
      expect(JSON.parse(answered.stdout)).toMatchObject({
        block: { state: 'unblocked', unblockedBy: 'agent:cur/cur-1' },
      });
      expect(await store.db.selectFrom('notification').select(['kind', 'role']).execute()).toEqual([
        { kind: 'block', role: 'curator' },
        { kind: 'answer', role: 'worker' },
      ]);

      const followed = capture();
      expect(
        await runCli(['followup', 'B1', 'Also check v3.', '--json'], {
          clientConfig: { ...clientConfig('unused'), session: undefined, token: 'operator-token' },
          io: followed.io,
        }),
      ).toBe(0);
      const followUp = JSON.parse(followed.stdout) as { comment: { id: string } };
      expect(followUp).toMatchObject({ comment: { block: 'B1', author: 'operator' } });
      expect(await store.db.selectFrom('notification').select(['kind', 'role']).execute()).toEqual([
        { kind: 'block', role: 'curator' },
        { kind: 'answer', role: 'worker' },
        { kind: 'answer', role: 'worker' },
      ]);
      const workerInbox = capture();
      expect(
        await runCli(['inbox', '--json'], {
          clientConfig: clientConfig('worker-1'),
          io: workerInbox.io,
        }),
      ).toBe(0);
      expect(
        (JSON.parse(workerInbox.stdout) as { comments: { id: string }[] }).comments.map(
          (comment) => comment.id,
        ),
      ).toContain(followUp.comment.id);
      // Every write here came through the board CLI, which reports its write path to the agent API.
      const vias = await store.db.selectFrom('event').select('via').execute();
      expect(vias.length).toBeGreaterThan(1);
      expect(vias.map((event) => event.via)).toEqual(vias.map(() => 'cli'));
    } finally {
      try {
        await app?.close();
      } finally {
        await store.close();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('a linked worker neither lists nor acks a held curator answer and cannot ack a curator block before the first ring', async () => {
    const home = mkdtempSync(join(tmpdir(), 'board-api-curator-ack-'));
    const store = openStore(join(home, 'board.db'));
    let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
    try {
      const config = configSchema.parse({
        projects: [
          {
            id: 'proj',
            tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
            repos: ['o/r'],
            operatorGithubLogin: 'operator',
            spurProjects: [
              { name: 'web', role: 'worker' },
              { name: 'cur', role: 'curator' },
            ],
          },
        ],
        operator: { slack: 'operator' },
        slack: SLACK_ON,
        digest: { tz: 'UTC' },
      });
      const clock = { now: () => Date.parse('2026-11-04T08:00:00.000Z') };
      await store.transaction(async (trx) => {
        await trx
          .insertInto('task')
          .values({
            ...sampleRows.task,
            key: 'o/r#101',
            project: 'proj',
            column: 'qa',
            membership: 'active',
            archive_reason: null,
          })
          .execute();
        await trx
          .insertInto('link')
          .values({
            ...sampleRows.link,
            entity: 'session',
            repo: null,
            number: null,
            pr_state: null,
            session_id: 'worker-1',
            role: 'worker',
          })
          .execute();
      });
      const apply = createApply({ store, clock, config });
      const ops = createBlockMutations(config);
      const own = await apply(ops.ask, { task: 'o/r#101', text: 'Q?' }, 'agent:cur/cur-1', 'own');
      const answered = await apply(
        ops.answer,
        { block: own.block.id, text: 'A.' },
        'operator',
        'answer',
      );
      const held = await apply(
        ops.ask,
        { task: 'o/r#101', text: 'Q2?' },
        'agent:web/worker-2',
        'q2',
      );
      expect(held.block.addressee).toBe('curator');
      expect(
        await store.db
          .selectFrom('notification')
          .select(['kind', 'role', 'recipient_session'])
          .orderBy('id')
          .execute(),
      ).toEqual([
        { kind: 'answer', role: 'curator', recipient_session: null },
        { kind: 'block', role: 'curator', recipient_session: null },
      ]);
      app = await createApiServer({
        store,
        config,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: (id) =>
          Promise.resolve({ project: id.startsWith('cur-') ? 'cur' : 'web', status: 'running' }),
        verifyToken: () => Promise.resolve(null),
        registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
        logRequest: () => {},
      });
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const asWorker = {
        address: new URL(`http://127.0.0.1:${String(address.port)}`),
        session: 'worker-1',
        token: undefined,
        connectTimeoutMs: 2_000,
        responseTimeoutMs: 2_000,
      };
      const inbox = capture();
      expect(await runCli(['inbox', '--json'], { clientConfig: asWorker, io: inbox.io })).toBe(0);
      expect(JSON.parse(inbox.stdout)).toMatchObject({ comments: [] });
      for (const id of [`${answered.comment.id}@1`, held.block.id]) {
        const acked = capture();
        expect(
          await runCli(['inbox', 'ack', id, '--json'], { clientConfig: asWorker, io: acked.io }),
          id,
        ).not.toBe(0);
        expect(acked.stdout + acked.stderr, id).toContain('forbidden');
      }
      expect(await store.db.selectFrom('notification').select('acked_at').execute()).toEqual([
        { acked_at: null },
        { acked_at: null },
      ]);
    } finally {
      try {
        await app?.close();
      } finally {
        await store.close();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  describe('with a curator', () => {
    async function curatorApi() {
      const home = mkdtempSync(join(tmpdir(), 'board-api-note-'));
      const store = openStore(join(home, 'board.db'));
      const config = configSchema.parse({
        projects: [
          {
            id: 'proj',
            tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
            repos: ['o/r'],
            operatorGithubLogin: 'operator',
            spurProjects: [
              { name: 'web', role: 'worker' },
              { name: 'cur', role: 'curator' },
            ],
          },
        ],
        operator: { slack: 'operator' },
        slack: SLACK_ON,
        digest: { tz: 'UTC' },
      });
      const clock = { now: () => Date.parse('2026-11-04T08:00:00.000Z') };
      await store.transaction(async (trx) => {
        await trx
          .insertInto('task')
          .values({
            ...sampleRows.task,
            key: 'o/r#101',
            project: 'proj',
            column: 'dev',
            membership: 'active',
            archive_reason: null,
          })
          .execute();
      });
      const app = await createApiServer({
        store,
        config,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: (id) =>
          Promise.resolve({ project: id.startsWith('cur-') ? 'cur' : 'web', status: 'running' }),
        verifyToken: () => Promise.resolve(null),
        registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
        logRequest: () => {},
      });
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const board = async (session: string, args: string[]) => {
        const io = capture();
        const code = await runCli([...args, '--json'], {
          clientConfig: {
            address: new URL(`http://127.0.0.1:${String(address.port)}`),
            session,
            token: undefined,
            connectTimeoutMs: 2_000,
            responseTimeoutMs: 2_000,
          },
          io: io.io,
        });
        return { code, stdout: io.stdout };
      };
      const close = async () => {
        try {
          await app.close();
        } finally {
          await store.close();
          rmSync(home, { recursive: true, force: true });
        }
      };
      return { store, board, close };
    }

    it('escalates with a note', async () => {
      const { store, board, close } = await curatorApi();
      try {
        expect((await board('worker-1', ['ask', 'o/r#101', 'Which version?'])).code).toBe(0);
        const escalated = await board('cur-1', ['escalate', 'B1', '--note', 'Owner is away.']);
        expect(escalated.code).toBe(0);
        expect(JSON.parse(escalated.stdout)).toMatchObject({ block: { addressee: 'operator' } });
        const rows = await store.db.selectFrom('outbox').selectAll().orderBy('id').execute();
        expect(rows.map((row) => row.kind)).toEqual(['conversation.open', 'conversation.reply']);
        expect(JSON.parse(rows[0]?.payload ?? '{}')).toMatchObject({ text: 'Which version?' });
        expect(JSON.parse(rows[1]?.payload ?? '{}')).toMatchObject({ text: 'Owner is away.' });
        expect(rows[1]?.parent_outbox_id).toBe(rows[0]?.id);
      } finally {
        await close();
      }
    });

    it('withdraws from a new curator session', async () => {
      const { board, close } = await curatorApi();
      try {
        expect((await board('cur-1', ['ask', 'o/r#101', 'Which version?'])).code).toBe(0);
        const withdrawn = await board('cur-2', ['unblock', 'B1', '--withdraw', 'Settled.']);
        expect(withdrawn.code).toBe(0);
        expect(JSON.parse(withdrawn.stdout)).toMatchObject({
          block: {
            outcome: 'withdrawn',
            outcomeReason: 'Settled.',
            unblockedBy: 'agent:cur/cur-2',
          },
        });
      } finally {
        await close();
      }
    });
  });

  it('parses task queries and startup without an unknown outcome', async () => {
    const home = mkdtempSync(join(tmpdir(), 'board-api-cli-'));
    let store: ReturnType<typeof openStore> | undefined;
    let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
    try {
      store = openStore(join(home, 'board.db'));
      await store.transaction(async (trx) => {
        await trx
          .insertInto('task')
          .values({
            id: 1,
            project: 'board',
            tracker_kind: 'github-issues',
            tracker_id: '101',
            key: 'o/r#101',
            membership: 'active',
            archive_reason: null,
            column: 'todo',
            shadow_column: null,
            created_at: '2026-11-04T08:00:00.000Z',
            last_change_at: null,
            terminal_at: null,
            archive_slot_at: null,
          })
          .execute();
        await trx
          .insertInto('link')
          .values({
            task_id: 1,
            entity: 'session',
            repo: null,
            number: null,
            pr_state: null,
            session_id: 'session-1',
            role: 'worker',
            source: 'manual',
            created_at: '2026-11-04T08:00:00.000Z',
          })
          .execute();
        await trx
          .insertInto('block')
          .values({
            id: 1,
            task_id: 1,
            type: 'code',
            reason: 'Inspect checks',
            author: 'operator',
            addressee_role: 'worker',
            target_column: null,
            state: 'open',
            outcome: null,
            outcome_reason: null,
            repeat_of: null,
            unblocked_by: null,
            unblocked_at: null,
            created_at: '2026-11-04T08:00:00.000Z',
          })
          .execute();
        await trx
          .insertInto('event')
          .values({
            at: '2026-11-04T08:00:00.000Z',
            project: 'board',
            task_id: 1,
            kind: 'task_added',
            actor: 'system',
            actor_ref: null,
            payload: '{}',
            v: 1,
            request_id: null,
          })
          .execute();
      });
      let ready = true;
      let stopping = false;
      const statuses: number[] = [];
      const statusGet: Query<'status.get'> = {
        id: 'status.get',
        resolveTargets() {
          return Promise.resolve([
            {
              kind: 'found' as const,
              value: { project: 'board', task: null, block: null, workers: [] },
            },
          ]);
        },
        run() {
          return Promise.resolve({
            tasks: [],
            columnGroups: [{ id: 'todo', columns: ['todo', 'triage', 'ready-for-dev'] }],
            projectBlocks: [],
            items: [],
            unlinkedPrs: [],
            unlinkedSessions: [],
            hiddenUnlinkedPrs: 0,
            hiddenUnlinkedSessions: 0,
            sources: [],
            warmingUp: true,
            spurUnavailable: null,
            hostLoad: null,
            host: null,
            services: [],
            transport: [],
            bindings: { columns: [], operators: [], curators: [], defaultAddressee: null },
            daemon: {
              version: '0.0.0-test',
              startedAt: '2026-11-04T08:00:00.000Z',
              lastDispatchAt: null,
            },
          });
        },
      };
      const config = configSchema.parse({
        projects: [
          {
            id: 'board',
            tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
            repos: ['o/r'],
            operatorGithubLogin: 'operator',
            spurProjects: [{ name: 'worker', role: 'worker' }],
          },
        ],
        operator: { slack: 'operator' },
        slack: SLACK_ON,
        digest: { tz: 'UTC' },
      });
      const clock = { now: () => Date.parse('2026-11-04T08:00:00.000Z') };
      const options = {
        store,
        config,
        port: 0,
        ready: () => ready,
        stopping: () => stopping,
        clock,
        lookupSession: () => Promise.resolve({ project: 'worker', status: 'running' as const }),
        verifyToken: () => Promise.resolve(null),
        registry: {
          ...createOperationRegistry({ config, clock, completeSince: new Map() }),
          'status.get': statusGet,
        },
        logRequest: ({ status }: { status: number }) => {
          statuses.push(status);
        },
      };
      app = await createApiServer(options);
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      options.port = address.port;
      const clientConfig = {
        address: new URL(`http://127.0.0.1:${String(address.port)}`),
        session: 'session-1',
        token: undefined,
        connectTimeoutMs: 2_000,
        responseTimeoutMs: 2_000,
      };

      const success = capture();
      expect(await runCli(['status', '--json'], { clientConfig, io: success.io })).toBe(0);
      expect(JSON.parse(success.stdout)).toEqual({
        tasks: [],
        columnGroups: [{ id: 'todo', columns: ['todo', 'triage', 'ready-for-dev'] }],
        projectBlocks: [],
        items: [],
        unlinkedPrs: [],
        unlinkedSessions: [],
        hiddenUnlinkedPrs: 0,
        hiddenUnlinkedSessions: 0,
        sources: [],
        warmingUp: true,
        spurUnavailable: null,
        hostLoad: null,
        host: null,
        services: [],
        transport: [],
        bindings: { columns: [], operators: [], curators: [], defaultAddressee: null },
        daemon: {
          version: '0.0.0-test',
          startedAt: '2026-11-04T08:00:00.000Z',
          lastDispatchAt: null,
        },
      });
      expect(success.stderr).toBe('');

      const schema = capture();
      expect(await runCli(['schema', '--json'], { clientConfig, io: schema.io })).toBe(0);
      const schemaValue = JSON.parse(schema.stdout) as { version: string; operations: unknown[] };
      expect(schemaValue.version).toMatch(/^[0-9a-f]{64}$/);
      expect(Array.isArray(schemaValue.operations)).toBe(true);
      expect(schema.stderr).toBe('');

      const workerSchema = capture();
      expect(
        await runCli(['schema', '--role', 'worker', '--json'], {
          clientConfig,
          io: workerSchema.io,
        }),
      ).toBe(0);
      const workerOperations = JSON.parse(workerSchema.stdout) as {
        operations: { id: string; cli: { command: string } }[];
      };
      expect(workerOperations.operations.map(({ id, cli }) => [id, cli.command])).toEqual(
        OPERATIONS.filter((operation) => roleCanUseOperation(operation, 'worker')).map(
          (operation) => [operation.id, operation.cli.command],
        ),
      );
      expect(workerOperations.operations.map(({ id }) => id)).not.toContain('token.list');
      expect(workerSchema.stderr).toBe('');

      const task = capture();
      expect(await runCli(['task', 'o/r#101', '--json'], { clientConfig, io: task.io })).toBe(0);
      expect(JSON.parse(task.stdout)).toMatchObject({
        task: { key: 'o/r#101' },
        blocks: [{ id: 'B1' }],
        comments: [],
      });
      const history = capture();
      expect(
        await runCli(['task', 'history', 'o/r#101', '--json'], { clientConfig, io: history.io }),
      ).toBe(0);
      expect(JSON.parse(history.stdout)).toMatchObject({
        task: { key: 'o/r#101' },
        events: [{ kind: 'task_added', actor: 'system' }],
      });
      const inbox = capture();
      expect(await runCli(['inbox', '--json'], { clientConfig, io: inbox.io })).toBe(0);
      expect(JSON.parse(inbox.stdout)).toMatchObject({ comments: [], blocks: [{ id: 'B1' }] });

      ready = false;
      const starting = capture();
      expect(await runCli(['status', '--json'], { clientConfig, io: starting.io })).toBe(3);
      expect(starting.stdout).toBe('');
      expect(errorEnvelopeSchema.parse(JSON.parse(starting.stderr))).toMatchObject({
        ok: false,
        error: { code: 'daemon_unavailable', recovery: { sideEffects: 'none' } },
      });

      stopping = true;
      const shutdown = capture();
      expect(await runCli(['status', '--json'], { clientConfig, io: shutdown.io })).toBe(3);
      expect(shutdown.stdout).toBe('');
      expect(errorEnvelopeSchema.parse(JSON.parse(shutdown.stderr))).toMatchObject({
        ok: false,
        error: {
          code: 'stopping',
          message: 'The daemon is stopping; nothing was applied.',
          recovery: { sideEffects: 'none' },
        },
      });
      expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 503, 503]);
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await store?.close();
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
    }
  });

  describe('token create', () => {
    const tokenConfig = configSchema.parse({
      projects: [
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
          repos: ['o/r'],
          operatorGithubLogin: 'operator',
          spurProjects: [{ name: 'worker', role: 'worker' }],
        },
      ],
      operator: { slack: 'operator' },
      slack: SLACK_ON,
      digest: { tz: 'UTC' },
    });
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    async function tokenBoard() {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'board-api-token-create-')));
      cleanups.push(() => {
        rmSync(home, { recursive: true, force: true });
        return Promise.resolve();
      });
      const store = openStore(join(home, 'board.db'));
      cleanups.push(() => store.close());
      let now = Date.parse('2026-11-04T10:00:00.000Z');
      const clock = { now: () => now };
      const app = await createApiServer({
        store,
        config: tokenConfig,
        port: 0,
        ready: () => true,
        clock,
        lookupSession: () => Promise.resolve(null),
        verifyToken: (token) => verifyOperatorToken(store, token, new Date(now), () => {}),
        registry: {},
        logRequest: () => {},
      });
      cleanups.push(() => app.close());
      await listenApiServer(app, 0);
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
      const env = { BOARD_DAEMON_URL: `http://127.0.0.1:${String(address.port)}` };
      const folder = (name: string) => {
        const path = join(home, name);
        mkdirSync(path);
        return path;
      };
      const row = (name: string) =>
        store.db
          .selectFrom('operator_token')
          .selectAll()
          .where('name', '=', name)
          .executeTakeFirst();
      const decide = async (name: string, decision: 'approve' | 'deny') => {
        const token = await row(name);
        if (token === undefined) throw new Error(`No token row for ${name}.`);
        await scanTransaction(store, tokenConfig, (trx) =>
          decideTokenInTransaction(trx, token.item_id, decision, new Date(now)),
        );
      };
      return {
        folder,
        row,
        decide,
        advance: (ms: number) => {
          now += ms;
        },
        revoke: (name: string) =>
          createApply({ store, clock, config: tokenConfig })(
            tokenRevokeMutation,
            { name },
            'operator',
            undefined,
          ),
        create: async (name: string, into: string) => {
          const output = capture();
          const code = await runCli(['token', 'create', '--name', name, '--into', into], {
            env,
            home,
            io: output.io,
          });
          return { code, stdout: output.stdout, stderr: output.stderr };
        },
      };
    }

    type TokenBoard = Awaited<ReturnType<typeof tokenBoard>>;
    const tokenFile = (folder: string) => join(folder, '.spur-board', 'token');
    const hashOfFile = (folder: string) =>
      createHash('sha256')
        .update(readFileSync(tokenFile(folder), 'utf8').trimEnd())
        .digest('hex');

    it('replaces an expired token file with a new pending request', async () => {
      const board = await tokenBoard();
      const into = board.folder('desk');
      expect((await board.create('desk', into)).code).toBe(0);
      const first = readFileSync(tokenFile(into), 'utf8');
      board.advance(15 * 60 * 1000);
      const again = await board.create('desk', into);
      expect(again.stderr).toBe('');
      expect(again.code).toBe(0);
      expect(again.stdout).toContain('"status":"pending"');
      expect(readFileSync(tokenFile(into), 'utf8')).not.toBe(first);
      expect(await board.row('desk')).toMatchObject({
        hash: hashOfFile(into),
        status: 'pending',
      });
    });

    it('refuses an approved token file and names it', async () => {
      const board = await tokenBoard();
      const into = board.folder('desk');
      expect((await board.create('desk', into)).code).toBe(0);
      await board.decide('desk', 'approve');
      const before = readFileSync(tokenFile(into));
      const refused = await board.create('other', into);
      expect(refused.code).toBe(4);
      expect(readFileSync(tokenFile(into))).toEqual(before);
      expect(refused.stderr).toContain(tokenFile(into));
      expect(refused.stderr).toContain('ask the operator');
      expect(refused.stderr).toContain('`board token revoke`');
      expect(await board.row('other')).toBeUndefined();
    });

    it.each([
      {
        state: 'denied',
        exit: 0,
        hint: undefined,
        arrange: async (board: TokenBoard, into: string) => {
          expect((await board.create('desk', into)).code).toBe(0);
          await board.decide('desk', 'deny');
          return 'desk';
        },
      },
      {
        state: 'pending',
        exit: 4,
        hint: 'Ask the operator',
        arrange: async (board: TokenBoard, into: string) => {
          expect((await board.create('desk', into)).code).toBe(0);
          return 'other';
        },
      },
      {
        state: 'revoked',
        exit: 4,
        hint: 'another --name',
        arrange: async (board: TokenBoard, into: string) => {
          expect((await board.create('desk', into)).code).toBe(0);
          await board.decide('desk', 'approve');
          await board.revoke('desk');
          return 'other';
        },
      },
      {
        state: 'unknown',
        exit: 4,
        hint: 'BOARD_DAEMON_URL',
        arrange: async (board: TokenBoard, into: string) => {
          expect((await board.create('desk', into)).code).toBe(0);
          board.advance(15 * 60 * 1000);
          expect((await board.create('desk', board.folder('elsewhere'))).code).toBe(0);
          return 'other';
        },
      },
    ])('handles a token file in the $state state', async ({ exit, hint, arrange }) => {
      const board = await tokenBoard();
      const into = board.folder('desk');
      const name = await arrange(board, into);
      const before = readFileSync(tokenFile(into));
      const result = await board.create(name, into);
      expect(result.code).toBe(exit);
      if (hint === undefined) {
        expect(readFileSync(tokenFile(into))).not.toEqual(before);
        expect(await board.row(name)).toMatchObject({ hash: hashOfFile(into), status: 'pending' });
      } else {
        expect(readFileSync(tokenFile(into))).toEqual(before);
        expect(result.stderr).toContain(tokenFile(into));
        expect(result.stderr).toContain(hint);
        expect(await board.row('other')).toBeUndefined();
      }
    });
  });
});
