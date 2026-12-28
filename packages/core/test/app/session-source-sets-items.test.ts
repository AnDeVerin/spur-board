import type { PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { getStatus } from '../../src/index.ts';
import {
  BASE,
  boardConfig,
  DEMO,
  REMOTE,
  session,
  twoSources,
  type Board,
} from '../support/two-sources.ts';

// A provider project beside a Spur project: `remote`'s worker project `far` takes its sessions
// from `sessions:provider`; `demo` stays on Spur.

const PROVIDER = 'sessions:provider';
const providedOptions = { sources: [{ name: 'provider' }], remote: 'provider' };
const provided = (hostLoad?: number) =>
  boardConfig({ ...providedOptions, ...(hostLoad === undefined ? {} : { hostLoad }) });
const far = (id: string, patch: Parameters<typeof session>[3] = {}, task: string | null = REMOTE) =>
  session(id, 'far', task ?? undefined, patch);
const local = (id: string, patch: Parameters<typeof session>[3] = {}, task: string | null = DEMO) =>
  session(id, 'worker', task ?? undefined, patch);

/** Both tasks on the board in To Do, then complete polls of Spur and the provider. */
async function started(
  board: Board,
  spur = [local('worker-1', {}, null)],
  provider = [far('provider-1', {}, null)],
) {
  await board.ticket(DEMO);
  await board.github('demo');
  await board.ticket(REMOTE);
  await board.github('remote');
  await board.sessions('spur', spur);
  await board.sessions(PROVIDER, provider);
}

const itemsLike = async (board: Board, pattern: RegExp) =>
  (await board.items()).filter((item) => pattern.test(item.item_key));

describe('a blind provider holds only its own project', () => {
  it('holds a provider-worker task with spur_blind and names the provider; a Spur task under a blind provider has no hold', async () => {
    const board = twoSources(provided());
    await started(board);
    await board.blind(PROVIDER);
    await board.tick();
    const remote = await board.why(REMOTE);
    expect(remote.holds).toContain('spur_blind');
    expect(remote.waitsFor).toMatchObject({
      kind: 'spur',
      text: 'session provider provider to be readable',
    });
    expect((await board.why(DEMO)).holds).not.toContain('spur_blind');
  });

  it('provider recovery opens the held Dev turn of the provider project', async () => {
    const board = twoSources(provided());
    await started(board);
    await board.blind(PROVIDER);
    await board.link(REMOTE, 'provider-1');
    await board.link(DEMO, 'worker-1');
    await board.tick();
    expect(await board.openTurn(REMOTE)).toBeNull();
    expect(await board.openTurn(DEMO)).toMatchObject({ column: 'dev', role: 'worker' });
    await board.recover(PROVIDER);
    expect(await board.openTurn(REMOTE)).toMatchObject({ column: 'dev', role: 'worker' });
  });

  it('keeps an untaken Done wrap-up turn of a provider-worker task open while the provider is blind', async () => {
    const board = twoSources(provided());
    await started(board, [], []);
    await board.ticket(DEMO, 'closed');
    await board.ticket(REMOTE, 'closed');
    await board.github('demo');
    await board.github('remote');
    await board.sessions('spur', []);
    await board.sessions(PROVIDER, []);
    await board.tick();
    // An untaken worker wrap-up turn on each Done task, with no recipient left.
    for (const key of [DEMO, REMOTE]) {
      const task = await board.task(key);
      expect(task.column).toBe('done');
      await board.store.db
        .insertInto('turn')
        .values({
          task_id: task.id,
          column: 'done',
          epoch: task.column_epoch,
          seq: 1,
          role: 'worker',
          reason: 'Wrap up.',
          handed: '[]',
          acked_by: null,
          acked_at: null,
          closed_at: null,
          closed_reason: null,
          created_at: board.at(),
        })
        .execute();
    }
    await board.blind(PROVIDER);
    await board.tick();
    expect(await board.openTurn(DEMO)).toBeNull();
    expect(await board.openTurn(REMOTE)).toMatchObject({ column: 'done', role: 'worker' });
    const ended = await board.store.db
      .selectFrom('session_snapshot')
      .select('id')
      .where('ended_at', 'is not', null)
      .execute();
    expect(ended).toEqual([]);
  });
});

describe('the Done wait names the sources it waits for', () => {
  const LEGACY = 'fresh polls of Spur and every GitHub repository since the last change';
  const doneGate = async (board: Board, key: string) =>
    (await board.why(key)).gates.find((gate) => gate.column === 'done')?.waitsFor;

  /** Both tickets closed with no PR, then fresh GitHub polls. */
  async function finished(board: Board) {
    await started(board, [], []);
    await board.ticket(DEMO, 'closed');
    await board.ticket(REMOTE, 'closed');
    await board.github('demo');
    await board.github('remote');
  }

  it('names a blind provider for its project and keeps the Spur text for a Spur project', async () => {
    const board = twoSources(provided());
    await finished(board);
    await board.blind(PROVIDER);
    await board.blind('spur');
    await board.tick();
    expect(await doneGate(board, REMOTE)).toBe(
      'fresh polls of session provider provider since the last change',
    );
    expect(await doneGate(board, DEMO)).toBe(LEGACY);
    expect((await board.task(REMOTE)).column).not.toBe('done');
  });

  it('names only Spur when a Spur and provider worker set waits on Spur alone', async () => {
    const board = twoSources(boardConfig({ ...providedOptions, remoteSpurWorker: true }));
    await finished(board);
    await board.sessions(PROVIDER, []);
    await board.blind('spur');
    await board.tick();
    expect(await doneGate(board, REMOTE)).toBe('fresh polls of Spur since the last change');
    expect((await board.task(REMOTE)).column).not.toBe('done');
  });

  it('names Spur and the provider in the lead when both are blind', async () => {
    const board = twoSources(boardConfig({ ...providedOptions, remoteSpurWorker: true }));
    await finished(board);
    await board.blind(PROVIDER);
    await board.blind('spur');
    await board.tick();
    expect((await board.why(REMOTE)).waitsFor?.text).toBe(
      'Spur and session provider provider to be readable',
    );
    expect((await board.task(REMOTE)).column).not.toBe('done');
  });

  it('names only the blind Spur on an open ticket when the provider last polled before the task', async () => {
    const board = twoSources(boardConfig({ ...providedOptions, remoteSpurWorker: true }));
    await board.sessions(PROVIDER, []);
    await board.ticket(DEMO);
    await board.github('demo');
    await board.ticket(REMOTE);
    await board.github('remote');
    await board.sessions('spur', []);
    await board.blind('spur');
    await board.tick();
    const why = await board.why(REMOTE);
    expect(why.holds).toContain('spur_blind');
    expect(why.waitsFor?.text).toBe('Spur to be readable');
  });
});

describe('items carry their session source', () => {
  it('gives a quiet provider holder a stuck-turn item of its source', async () => {
    const board = twoSources(provided());
    await started(board, [], [far('provider-1'), far('provider-2', {}, null)]);
    await board.tick();
    const turn = await board.openTurn(REMOTE);
    expect(turn).toMatchObject({ column: 'dev', role: 'worker' });
    await board.ack('agent:far/provider-1', turn?.id ?? '');
    board.wait(board.config.health.idleInDevAfterMs + 60_000);
    await board.sessions(PROVIDER, [far('provider-1'), far('provider-2', {}, null)]);
    await board.tick();
    await board.store.db
      .updateTable('notification')
      .set({ exhausted_at: board.at() })
      .where('kind', '=', 'turn_reminder')
      .execute();
    await board.tick();
    expect(await itemsLike(board, /^stuck-turn:/)).toEqual([
      { item_key: `stuck-turn:${turn?.id.slice(1) ?? ''}`, source: PROVIDER },
    ]);
  });

  it('gives an ended provider worker with no PR a health item of its source', async () => {
    const board = twoSources(provided());
    await started(board, [], [far('provider-1')]);
    await board.tick();
    const endedAt = new Date(board.now() + 1_000).toISOString();
    await board.sessions(PROVIDER, [
      far('provider-1', { lifecycle: 'completed', endedAt, endReason: 'complete' }),
    ]);
    await board.github('remote');
    const task = await board.task(REMOTE);
    expect(await itemsLike(board, /^health:/)).toEqual([
      { item_key: `health:${String(task.id)}:provider-1:worker_completed`, source: PROVIDER },
    ]);
  });

  it("keeps a Spur ended worker's item under a held pr-closed item while a provider is blind", async () => {
    const board = twoSources(provided());
    await started(board, [local('worker-1')]);
    await board.tick();
    const endedAt = new Date(board.now() + 1_000).toISOString();
    await board.sessions('spur', [
      local('worker-1', { lifecycle: 'completed', endedAt, endReason: 'complete' }),
    ]);
    await board.github('demo');
    const task = await board.task(DEMO);
    const key = `health:${String(task.id)}:worker-1:worker_completed`;
    expect(await itemsLike(board, /^health:/)).toEqual([{ item_key: key, source: 'spur' }]);
    // A merge from before the ticket was seen open, then a close the poll started before: the
    // pr-closed item is held, and the merge suppresses the worker-end alert only while it is.
    const pr = (number: number, patch: Partial<PrFacts>): PrFacts => ({
      repo: 'o/r',
      number,
      url: `https://github.com/o/r/pull/${String(number)}`,
      title: `${DEMO} work`,
      author: 'agent-bot',
      headSha: String(number).repeat(40).slice(0, 40),
      headBranch: `work-${String(number)}`,
      state: 'open',
      draft: false,
      mergeable: 'mergeable',
      mergeState: 'clean',
      requiredChecks: [],
      checks: [],
      reviews: [],
      reviewThreads: [],
      reviewRequests: [],
      ticketKeys: [DEMO],
      updatedAt: new Date(BASE).toISOString(),
      feedback: [],
      feedbackComplete: true,
      ...patch,
    });
    // The ticket, last changed before the merge, is seen open one tracker interval after it.
    const mergedAt = new Date(BASE + 500).toISOString();
    board.wait(board.config.adapters.githubIssues.intervalMs);
    await board.ticket(DEMO);
    const closedAt = new Date(board.now() + 60_000).toISOString();
    await board.github('demo', [
      pr(7, { state: 'merged', mergedAt, updatedAt: mergedAt }),
      pr(8, { state: 'closed', closedAt, updatedAt: closedAt }),
    ]);
    expect((await itemsLike(board, /^(health|pr-closed):/)).map((item) => item.item_key)).toEqual([
      key,
    ]);
    await board.blind(PROVIDER);
    await board.tick();
    expect(await itemsLike(board, /^health:/)).toEqual([{ item_key: key, source: 'spur' }]);
  });

  it('evaluates a worker of a retired source as not blind', async () => {
    const board = twoSources(provided());
    await started(board, [], []);
    const task = await board.task(DEMO);
    const endedAt = board.at();
    const detail = {
      ...local('gone-1', { lifecycle: 'completed', endedAt, endReason: 'vanished' }),
    };
    await board.store.db
      .insertInto('session_snapshot')
      .values({
        id: 'gone-1',
        spur_project: 'worker',
        branch: null,
        pr: null,
        raw_state: 'completed',
        state: 'completed',
        first_seen: endedAt,
        last_seen: endedAt,
        ended_at: endedAt,
        end_reason: 'vanished',
        detail: JSON.stringify(detail),
        source: 'sessions:gone',
        observed_at: endedAt,
        absent_since: null,
        finished_at: endedAt,
      })
      .execute();
    await board.store.db
      .insertInto('link')
      .values({
        task_id: task.id,
        entity: 'session',
        session_id: 'gone-1',
        role: 'worker',
        source: 'manual',
        created_at: endedAt,
      })
      .execute();
    await board.blind(PROVIDER);
    await board.github('demo');
    await board.sessions('spur', []);
    expect(await itemsLike(board, /^health:/)).toEqual([
      { item_key: `health:${String(task.id)}:gone-1:worker_vanished`, source: 'sessions:gone' },
    ]);
  });
});

describe('per-source host load', () => {
  const error = (since: string) => ({ health: 'error', healthSince: since }) as const;

  it('keeps a running Spur host-load episode across the update', async () => {
    const board = twoSources(provided(1));
    const episode = JSON.stringify({ startedAt: board.now() });
    await board.store.db
      .insertInto('meta')
      .values({ key: 'host_load_episode', value: episode })
      .execute();
    await started(board, [local('worker-1', error(board.at()))]);
    expect(await board.meta('host_load_episode')).toBe(episode);
    expect(await board.meta(`host_load_episode:${PROVIDER}`)).toBe('null');
  });

  it('counts provider error sessions in their own episode', async () => {
    const board = twoSources(provided(2));
    await started(
      board,
      [local('worker-1', error(board.at()))],
      [far('provider-1', error(board.at()))],
    );
    await board.tick();
    expect(await board.meta('host_load_episode')).toBe('null');
    expect(await board.meta(`host_load_episode:${PROVIDER}`)).toBe('null');
  });

  it("keeps each source's turn-stall observation under its own key", async () => {
    const board = twoSources(provided());
    await started(board);
    const observation = async (key: string) =>
      JSON.parse((await board.meta(key)) ?? 'null') as { blind: boolean } | null;
    expect(await observation('turn_stall_observation')).toMatchObject({ blind: false });
    expect(await observation(`turn_stall_observation:${PROVIDER}`)).toMatchObject({
      blind: false,
    });
    await board.blind(PROVIDER);
    expect(await observation(`turn_stall_observation:${PROVIDER}`)).toMatchObject({
      blind: true,
    });
    expect(await observation('turn_stall_observation')).toMatchObject({ blind: false });
  });

  it('stores a provider episode under its own key and shows it in status', async () => {
    const board = twoSources(provided(2));
    const since = board.at();
    await started(board, [], [far('provider-1', error(since)), far('provider-2', error(since))]);
    await board.tick();
    expect(await board.meta('host_load_episode')).toBe('null');
    expect(JSON.parse((await board.meta(`host_load_episode:${PROVIDER}`)) ?? 'null')).toEqual({
      startedAt: Date.parse(since),
    });
    const status = await getStatus({
      store: board.store,
      config: board.config,
      clock: { now: board.now },
      completeSince: board.core.completeSince,
    });
    expect(status.hostLoad).toBe('Host under load');
  });
});
