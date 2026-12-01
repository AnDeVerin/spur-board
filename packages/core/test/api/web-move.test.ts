import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, type AnyColumnId, type ColumnId } from '@spur-board/contracts';
import { expect, it } from 'vitest';
import { createWebServer, createOperationRegistry } from '../../src/index.ts';
import { openTempStore } from '../support/store.ts';
import { sampleRows } from '../store/sample-rows.ts';

const origin = 'https://web.example.test';
const headers = { host: 'web.example.test', origin, 'content-type': 'application/json' };
const post = (id: string, input: unknown) => ({
  method: 'POST' as const,
  url: `/v1/ops/${id}`,
  headers,
  payload: JSON.stringify({ input }),
});
async function setup() {
  const config = configSchema.parse({
    projects: [
      {
        id: 'proj',
        tracker: { type: 'github-issues', repo: 'o/r' },
        repos: ['o/r'],
        operatorGithubLogin: 'operator',
      },
    ],
    operator: { slack: 'operator' },
    digest: { tz: 'UTC' },
    web: { port: 4312, publicOrigin: origin },
  });
  const root = mkdtempSync(join(tmpdir(), 'web-move-assets-'));
  writeFileSync(join(root, 'index.html'), '<html>Board</html>');
  const store = openTempStore('web-move-').store;
  const clock = { now: () => Date.parse('2026-11-04T08:00:00Z') };
  const app = await createWebServer({
    store,
    config,
    clock,
    webRoot: root,
    logRequest: () => {},
    registry: createOperationRegistry({ config, clock, completeSince: new Map() }),
    ready: () => true,
    firstPollDone: () => Promise.resolve(true),
  });
  return { app, store, root };
}

it('manually moves as operator with an explicit key, exact reason and web provenance', async () => {
  const { app, store, root } = await setup();
  try {
    await store.db
      .insertInto('task')
      .values({ ...sampleRows.task, membership: 'active', archive_reason: null, column: 'todo' })
      .execute();
    const reason = '  Ready\r\n\t<script> <!chan\u006eel> <@U123> *bold* `code` &  ';
    const request = post('task.move', {
      mode: 'manual',
      task: 'o/r#101',
      column: 'ready-for-dev',
      reason,
    });
    for (const key of [undefined, '', '   ']) {
      const response = await app.inject({
        ...request,
        payload: JSON.stringify({
          input: { mode: 'manual', task: 'o/r#101', column: 'ready-for-dev', reason },
          ...(key === undefined ? {} : { key }),
        }),
      });
      expect(response.statusCode).toBe(400);
    }
    const payload = JSON.stringify({
      input: { mode: 'manual', task: 'o/r#101', column: 'ready-for-dev', reason },
      key: 'web-manual',
    });
    const response = await app.inject({ ...request, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      value: { from: 'todo', to: 'ready-for-dev', column: 'ready-for-dev', settled: [] },
    });
    const event = await store.db
      .selectFrom('event')
      .selectAll()
      .where('kind', '=', 'task_manually_moved')
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({ actor: 'operator', via: 'web', request_id: 'web-manual' });
    expect(JSON.parse(event.payload)).toEqual({ from: 'todo', to: 'ready-for-dev', reason });
    const replay: unknown = (await app.inject({ ...request, payload })).json();
    const original: unknown = response.json();
    expect(replay).toMatchObject({ ok: true });
    expect(original).toMatchObject({ ok: true });
    const inputOutput = (value: unknown) => {
      if (typeof value !== 'object' || value === null || !('value' in value))
        throw new Error('Missing value');
      return value.value;
    };
    expect(inputOutput(replay)).toEqual(inputOutput(original));
    expect(
      await store.db
        .selectFrom('event')
        .select('id')
        .where('kind', '=', 'task_manually_moved')
        .execute(),
    ).toHaveLength(1);
    const history = await app.inject(post('task.history', { task: 'o/r#101' }));
    expect(history.json()).toMatchObject({
      value: {
        events: [
          expect.objectContaining({
            kind: 'task_manually_moved',
            actor: 'operator',
            via: 'web',
            summary: `Manually moved todo → ready-for-dev: ${reason}`.replace(/\s+/g, ' ').trim(),
          }),
        ],
      },
    });
  } finally {
    await app.close();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('reorders as operator with an explicit key and web provenance', async () => {
  const { app, store, root } = await setup();
  try {
    for (const [id, key] of [
      [1, 'o/r#101'],
      [2, 'o/r#102'],
    ] as const)
      await store.db
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id,
          key,
          tracker_id: key,
          membership: 'active',
          archive_reason: null,
          column: 'todo',
        })
        .execute();
    const input = { mode: 'top', task: 'o/r#102' };
    for (const key of [undefined, '', '   ']) {
      const response = await app.inject({
        ...post('task.order', input),
        payload: JSON.stringify({ input, ...(key === undefined ? {} : { key }) }),
      });
      expect(response.statusCode).toBe(400);
    }
    const response = await app.inject({
      ...post('task.order', input),
      payload: JSON.stringify({ input, key: 'web-order' }),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      value: { position: 1, previous: null, next: 'o/r#101' },
    });
    const event = await store.db
      .selectFrom('event')
      .selectAll()
      .where('kind', '=', 'task_reordered')
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({ actor: 'operator', via: 'web', request_id: 'web-order' });
    expect(JSON.parse(event.payload)).toEqual({ column: 'todo', from: 2, to: 1 });
  } finally {
    await app.close();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('refuses to reorder a reviews task with order_not_allowed and writes nothing', async () => {
  const { app, store, root } = await setup();
  try {
    // The store types a task's column as a dev column; a reviews task sits in a reviews column.
    const agentReview: AnyColumnId = 'agent-review';
    for (const [id, key] of [
      [1, 'o/r#101'],
      [2, 'o/r#102'],
    ] as const)
      await store.db
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id,
          key,
          tracker_id: key,
          membership: 'active',
          archive_reason: null,
          column: agentReview as ColumnId,
          flow: 'reviews',
        })
        .execute();
    const response = await app.inject({
      ...post('task.order', { mode: 'top', task: 'o/r#102' }),
      payload: JSON.stringify({ input: { mode: 'top', task: 'o/r#102' }, key: 'web-order' }),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'order_not_allowed', status: 409 });
    expect(
      await store.db
        .selectFrom('event')
        .select('id')
        .where('kind', '=', 'task_reordered')
        .execute(),
    ).toEqual([]);
    expect(
      await store.db.selectFrom('task').select(['key', 'position']).orderBy('id').execute(),
    ).toEqual([
      { key: 'o/r#101', position: 1 },
      { key: 'o/r#102', position: 2 },
    ]);
  } finally {
    await app.close();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
