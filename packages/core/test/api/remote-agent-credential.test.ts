import type { Config } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { remoteAgentCredential, type LiveSession, type Store } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { expectSameAnswer } from '../support/integration.ts';
import {
  bearer,
  credential,
  expectOk,
  expectRefused,
  FAR_SECRET,
  NOW,
  parsed,
  remoteApp,
  seed,
  snapshotOf,
  VECTOR_SECRET,
} from '../support/remote-agents.ts';

// The credential check order of the remote agents listener: the mac, the source's secret, the
// stored or looked-up session, its project, and the guarded end of a session confirmed gone.

describe('remote agents listener credential', () => {
  it('acts as the agent of a live session of an assigned project, stored or not', async () => {
    const { store, call, actors, lookupSession } = await remoteApp();
    await seed(store, 'prov-1');
    expectOk(await call(bearer(credential('prov-1'))));
    expect(lookupSession).not.toHaveBeenCalled();
    // Never stored: the source that owns the id is asked.
    expectOk(await call({ ...bearer(credential('prov-2')), 'x-board-via': 'mcp' }));
    expect(lookupSession).toHaveBeenCalledExactlyOnceWith('prov-2');
    expect(actors).toEqual(['agent:remote/prov-1', 'agent:remote/prov-2']);
  });

  it.each<[string, Record<string, string>]>([
    ['missing', { SESSION_SOURCE_AGENT_SECRET_FAR: FAR_SECRET }],
    ['shorter than 32 characters', { SESSION_SOURCE_AGENT_SECRET_PROVIDER: 'x'.repeat(31) }],
    [
      'with whitespace',
      { SESSION_SOURCE_AGENT_SECRET_PROVIDER: `${'x'.repeat(20)} ${'x'.repeat(20)}` },
    ],
    [
      'equal to its token',
      {
        SESSION_SOURCE_AGENT_SECRET_PROVIDER: VECTOR_SECRET,
        SESSION_SOURCE_TOKEN_PROVIDER: VECTOR_SECRET,
      },
    ],
  ])('accepts no credential of a source whose secret is %s', async (_name, secrets) => {
    const { store, call, actors } = await remoteApp({ secrets });
    await seed(store, 'prov-1');
    const value = remoteAgentCredential(
      secrets['SESSION_SOURCE_AGENT_SECRET_PROVIDER'] ?? VECTOR_SECRET,
      'prov-1',
    );
    const refused = await call(bearer(value));
    expect(refused.statusCode).toBe(403);
    expectSameAnswer([refused, await call(bearer('sbra_not-a-credential'))]);
    expect(actors).toEqual([]);
  });

  it('gives one answer to every credential that proves no session', async () => {
    const lookupSession = (id: string) =>
      Promise.resolve<LiveSession | null>(
        id === 'prov-1' ? { project: 'remote', status: 'running' } : null,
      );
    const { call, actors } = await remoteApp({ lookupSession });
    const mac = credential('prov-1').split('.').at(-1) ?? '';
    const answers = await Promise.all(
      [
        {},
        bearer('sbra_prov-1'),
        bearer('sbra_.' + mac),
        bearer(`prov-1.${mac}`),
        bearer(`sbra_prov-1.${mac}=`),
        bearer(`sbra_prov-1.${mac.slice(1)}`),
        bearer(`sbra_prov-1.${mac}AA`),
        bearer(remoteAgentCredential(VECTOR_SECRET, 'other-1')),
        bearer(remoteAgentCredential(VECTOR_SECRET, 'zzz-1')),
        bearer(remoteAgentCredential('x'.repeat(40), 'prov-1')),
        bearer(remoteAgentCredential(VECTOR_SECRET, 'prov-9')),
        { authorization: `Basic ${credential('prov-1')}` },
      ].map((headers) => call(headers)),
    );
    expect(answers[0]?.statusCode).toBe(403);
    expectSameAnswer(answers);
    expect(actors).toEqual([]);
  });

  it('refuses a project with no role in any Board project with its own hint', async () => {
    // Only a hand-built config gets here: parsing lists every assigned project somewhere. The
    // board-wide entry keeps `faraway` assigned to `far` with no role in any Board project.
    const faraway = parsed.projects[0]?.spurProjects.find((spur) => spur.name === 'faraway');
    const unlisted: Config = {
      ...parsed,
      spurProjects: [faraway as unknown as Config['spurProjects'][number]],
      projects: parsed.projects.map((project) => ({
        ...project,
        spurProjects: project.spurProjects.filter((spur) => spur.name !== 'faraway'),
      })),
    };
    const { store, call } = await remoteApp({ config: unlisted });
    await seed(store, 'far-1', { spur_project: 'faraway', source: 'sessions:far' });
    const refused = await call(bearer(remoteAgentCredential(FAR_SECRET, 'far-1')));
    expect(refused.statusCode).toBe(403);
    const { hint } = refused.json<{ hint: string }>();
    expect(hint).toContain('projects[].spurProjects');
    expect(hint).not.toContain('Spur session');
    expect(hint).not.toContain('SPUR_SESSION');
  });

  it('binds a credential to its own live session of an assigned project', async () => {
    const lookupSession = (id: string) =>
      Promise.resolve<LiveSession | null>(
        id === 'prov-5' ? { project: 'local', status: 'running' } : null,
      );
    const { store, call, actors } = await remoteApp({ lookupSession });
    await seed(store, 'prov-1');
    await seed(store, 'prov-2', { ended: true });
    await seed(store, 'prov-3', { source: 'spur' });
    await seed(store, 'prov-4', { spur_project: 'local' });
    const mac = credential('prov-1').split('.').at(-1) ?? '';
    expectSameAnswer([
      await call(bearer(`sbra_prov-9.${mac}`)),
      await call(bearer('sbra_not-a-credential')),
    ]);
    for (const id of ['prov-2', 'prov-3', 'prov-4', 'prov-5']) {
      const refused = await call(bearer(credential(id)));
      expect(refused.statusCode, id).toBe(403);
    }
    expect(actors).toEqual([]);
  });

  it('ends an absent session its source confirms gone, unless it was relisted', async () => {
    const relisted = { store: undefined as Store | undefined };
    // Listed again while the lookup runs, so the 404 must not end it.
    const relist = (store: Store) =>
      scanTransaction(store, parsed, async (trx) => {
        await trx
          .updateTable('session_snapshot')
          .set({ absent_since: null })
          .where('id', '=', 'prov-3')
          .execute();
      });
    const lookupSession = async (id: string): Promise<LiveSession | null> => {
      if (id === 'prov-2') return { project: 'remote', status: 'running' };
      if (id === 'prov-3' && relisted.store !== undefined) await relist(relisted.store);
      return null;
    };
    const { store, call, actors } = await remoteApp({ lookupSession });
    relisted.store = store;
    await seed(store, 'prov-1', { absent: true });
    await seed(store, 'prov-2', { absent: true });
    await seed(store, 'prov-3', { absent: true });
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(403);
    expect(await snapshotOf(store, 'prov-1')).toMatchObject({
      ended_at: new Date(NOW).toISOString(),
      end_reason: 'vanished',
    });
    expectOk(await call(bearer(credential('prov-2'))));
    expect((await call(bearer(credential('prov-3')))).statusCode).toBe(403);
    expect(await snapshotOf(store, 'prov-3')).toEqual({
      ended_at: null,
      end_reason: null,
      absent_since: null,
    });
    expect(actors).toEqual(['agent:remote/prov-2']);
  });

  it('ends an absent session its source reports ended, unless it was relisted', async () => {
    const provider = { down: false, store: undefined as Store | undefined };
    const relist = (store: Store) =>
      scanTransaction(store, parsed, async (trx) => {
        await trx
          .updateTable('session_snapshot')
          .set({ absent_since: null })
          .where('id', '=', 'prov-3')
          .execute();
      });
    const lookupSession = async (id: string): Promise<LiveSession | null> => {
      if (provider.down) throw new Error('provider down');
      if (id === 'prov-3' && provider.store !== undefined) await relist(provider.store);
      return { project: 'remote', status: 'killed' };
    };
    const { store, call, actors } = await remoteApp({ lookupSession });
    provider.store = store;
    await seed(store, 'prov-1', { absent: true });
    await seed(store, 'prov-3', { absent: true });
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(403);
    expect(await snapshotOf(store, 'prov-1')).toMatchObject({
      ended_at: new Date(NOW).toISOString(),
      end_reason: 'kill',
    });
    // The end holds once the provider cannot answer: no cached identity lets it act again.
    provider.down = true;
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(403);
    provider.down = false;
    expect((await call(bearer(credential('prov-3')))).statusCode).toBe(403);
    expect(await snapshotOf(store, 'prov-3')).toEqual({
      ended_at: null,
      end_reason: null,
      absent_since: null,
    });
    expect(actors).toEqual([]);
  });

  it('ends an absent stopped session its source reports completed', async () => {
    const provider = { down: false };
    const lookupSession = (): Promise<LiveSession | null> =>
      provider.down
        ? Promise.reject(new Error('provider down'))
        : Promise.resolve({ project: 'remote', status: 'completed' });
    const { store, call, actors } = await remoteApp({ lookupSession });
    await seed(store, 'prov-1', {
      absent: true,
      facts: { lifecycle: 'stopped', stopReason: 'stale_timeout' },
    });
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(403);
    expect(await snapshotOf(store, 'prov-1')).toMatchObject({
      ended_at: new Date(NOW).toISOString(),
      end_reason: 'complete',
    });
    provider.down = true;
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(403);
    expect(actors).toEqual([]);
  });

  it('accepts a stored session while the lookup fails and refuses an unknown one', async () => {
    const lookupSession = () => Promise.reject(new Error('provider down'));
    const { store, call, actors } = await remoteApp({ lookupSession });
    await seed(store, 'prov-1', { absent: true });
    expectOk(await call(bearer(credential('prov-1'))));
    const unknown = await call(bearer(credential('prov-2')));
    expect(unknown.statusCode).toBe(503);
    expectRefused(unknown, 'identity_unavailable');
    expect(actors).toEqual(['agent:remote/prov-1']);
  });

  it('refuses an operator-only operation such as token.list', async () => {
    const { store, call } = await remoteApp();
    await seed(store, 'prov-1');
    const refused = await call(bearer(credential('prov-1')), 'token.list', {});
    expect(refused.statusCode).toBe(403);
    expectRefused(refused);
  });

  it('logs the session of an accepted credential and nothing of a refused one', async () => {
    const { store, call, logRequest } = await remoteApp();
    await seed(store, 'prov-1');
    await call(bearer(credential('prov-1')));
    await call(bearer(`${credential('prov-1')}x`));
    const entries = logRequest.mock.calls.map(([entry]) => entry);
    expect(entries.map(({ status, session }) => [status, session])).toEqual([
      [200, 'prov-1'],
      [403, undefined],
    ]);
    expect(JSON.stringify(entries)).not.toContain(credential('prov-1').split('.').at(-1));
  });
});
