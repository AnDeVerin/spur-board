import { randomUUID } from 'node:crypto';
import { OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.ts';
import { cliPackageVersion, clientCatalogVersion } from '../src/version.ts';
import { boardHome, capture, fakeDaemon, warnings } from './support/catalog-daemon.ts';

const otherCatalog = 'f'.repeat(64);
const statusPost = 'POST /v1/ops/status.get';
const schemaGet = 'GET /v1/schema';
const credential = 'sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA';

const example = OPERATIONS.find((op) => op.id === 'status.get')?.examples[0].output;
if (example === undefined) throw new Error('status.get has no example');
const statusExample = example;

/** The status.get example with the daemon reporting `version`. */
function reporting(version: string) {
  return { ...statusExample, daemon: { ...statusExample.daemon, version } };
}

function withoutDaemon(): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...statusExample };
  delete rest['daemon'];
  return rest;
}

/** This CLI's release with a pre-release tag: an equal core, a different release. */
function preRelease(): string {
  return `${(cliPackageVersion() ?? '').split('-')[0] ?? ''}-rc.1`;
}

interface Report {
  client: { version: string | null; catalog: string };
  daemon: { version: string | null; catalog: string };
  match: boolean;
  sameRelease: boolean | null;
  update: 'client' | 'daemon' | 'both' | null;
}

async function boardVersion(env: NodeJS.ProcessEnv, argv = ['version', '--json']) {
  const output = capture();
  const code = await runCli(argv, { env, io: output.io });
  return { code, stdout: output.stdout, stderr: output.stderr };
}

/** Runs `board version --json` with an operator token against `url`. */
async function versionAt(url: string) {
  const result = await boardVersion({
    BOARD_HOME: boardHome(),
    BOARD_DAEMON_URL: url,
    BOARD_TOKEN: 'token',
  });
  return {
    ...result,
    report: (result.stdout ? JSON.parse(result.stdout) : undefined) as Report | undefined,
  };
}

function notices(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line.startsWith('notice:'));
}

function errorCode(stderr: string): string {
  return (JSON.parse(stderr) as { error: { code: string } }).error.code;
}

async function daemonAt(catalog: string, output: unknown) {
  const daemon = await fakeDaemon({ version: catalog, instance: randomUUID() });
  daemon.state.output = output;
  return daemon;
}

describe('board version', () => {
  it('T1: the same release on both sides exits 0 with matching catalogs and no update', async () => {
    const catalog = await clientCatalogVersion();
    const client = cliPackageVersion() ?? '';
    const daemon = await daemonAt(catalog, reporting(client));
    const result = await versionAt(daemon.url);
    expect(result.code, result.stderr).toBe(0);
    expect(result.report).toEqual({
      client: { version: client, catalog },
      daemon: { version: client, catalog },
      match: true,
      sameRelease: true,
      update: null,
    });
    expect(result.stderr).toBe('');
    expect(daemon.log).toEqual([schemaGet, statusPost]);
  });

  it('T2: an older client against a newer daemon with another catalog exits 3 and says to update this CLI', async () => {
    const daemon = await daemonAt(otherCatalog, reporting('1.0.0'));
    const result = await versionAt(daemon.url);
    expect(result.code).toBe(3);
    expect(result.report).toMatchObject({
      client: { version: cliPackageVersion() },
      daemon: { version: '1.0.0', catalog: otherCatalog },
      match: false,
      sameRelease: false,
      update: 'client',
    });
    const lines = warnings(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('update this CLI');
    expect(lines[0]).toContain('spur-board@1.0.0');
    expect(lines[0]).not.toContain('board service restart');
    expect(notices(result.stderr)).toEqual([]);
  });

  it('T3: a newer client against an older daemon with another catalog exits 3 and says to update the daemon', async () => {
    const daemon = await daemonAt(otherCatalog, reporting('0.0.0'));
    const result = await versionAt(daemon.url);
    expect(result.code).toBe(3);
    expect(result.report).toMatchObject({
      daemon: { version: '0.0.0' },
      match: false,
      sameRelease: false,
      update: 'daemon',
    });
    const lines = warnings(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('update the daemon');
    // Bare `board update` installs `latest`, which can carry yet another catalog.
    expect(lines[0]).toContain(`board update ${cliPackageVersion() ?? ''}\``);
    expect(lines[0]).toContain('board service restart');
    expect(lines[0]).not.toContain('update this CLI');
  });

  it.each([
    { release: '1.0.0', update: 'client', markers: ['update this CLI', 'spur-board@1.0.0'] },
    {
      release: '0.0.0',
      update: 'daemon',
      markers: ['update the daemon', `board update ${cliPackageVersion() ?? ''}\``],
    },
  ])(
    'T4: different releases with one catalog exit 0 with a notice to update the $update',
    async ({ release, update, markers }) => {
      const catalog = await clientCatalogVersion();
      const daemon = await daemonAt(catalog, reporting(release));
      const result = await versionAt(daemon.url);
      expect(result.code, result.stderr).toBe(0);
      expect(result.report).toMatchObject({ match: true, sameRelease: false, update });
      const lines = notices(result.stderr);
      expect(lines).toHaveLength(1);
      for (const marker of markers) expect(lines[0]).toContain(marker);
      expect(warnings(result.stderr)).toEqual([]);
      expect(daemon.log).toEqual([schemaGet, statusPost]);
    },
  );

  it('T5: a source-built client against a released daemon with the same catalog exits 0', async () => {
    const daemon = await daemonAt(await clientCatalogVersion(), reporting('2.2.0'));
    const result = await versionAt(daemon.url);
    expect(result.code, result.stderr).toBe(0);
    expect(result.report?.client.version).toBe(cliPackageVersion());
    expect(result.report?.daemon.version).toBe('2.2.0');
    expect(result.report?.match).toBe(true);
  });

  it.each([
    { name: 'a remote agent credential', env: { BOARD_TOKEN: credential }, secret: credential },
    { name: 'a session', env: { SPUR_SESSION: 'session-1' }, secret: 'session-1' },
    { name: 'an operator token', env: { BOARD_TOKEN: 'operator-token' }, secret: 'operator-token' },
  ])(
    'T6: works with $name and no config.yaml, and prints no credential',
    async ({ env, secret }) => {
      const daemon = await daemonAt(await clientCatalogVersion(), undefined);
      const result = await boardVersion({
        BOARD_HOME: boardHome(),
        BOARD_DAEMON_URL: daemon.url,
        ...env,
      });
      expect(result.code, result.stderr).toBe(0);
      const [schema, status] = daemon.headers;
      expect(schema).toEqual({ entry: schemaGet, authorization: undefined, session: undefined });
      expect(status?.entry).toBe(statusPost);
      if ('SPUR_SESSION' in env) {
        expect(status).toMatchObject({ session: secret, authorization: undefined });
      } else {
        expect(status).toMatchObject({ authorization: `Bearer ${secret}`, session: undefined });
      }
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
      expect(result.stdout).not.toContain('mrrC0WI0');
      expect(result.stderr).not.toContain('mrrC0WI0');
    },
  );

  it.each([
    { name: 'an unknown version', output: () => reporting('unknown'), readable: false },
    { name: 'no daemon field', output: withoutDaemon, readable: false },
    { name: 'an equal core', output: () => reporting(preRelease()), readable: true },
    {
      name: 'the same release',
      output: () => reporting(cliPackageVersion() ?? ''),
      readable: true,
    },
  ])(
    'T7: differing catalogs with $name exit 3 and name both sides',
    async ({ name, output, readable }) => {
      const daemon = await daemonAt(otherCatalog, output());
      const result = await versionAt(daemon.url);
      expect(result.code).toBe(3);
      expect(result.report?.match).toBe(false);
      expect(result.report?.update).toBe('both');
      if (!readable) expect(result.report?.daemon.version).toBeNull();
      expect(result.report?.sameRelease).toBe(readable ? name === 'the same release' : null);
      const lines = warnings(result.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('update this CLI');
      expect(lines[0]).toContain('update the daemon');
      expect(lines[0]).toContain(`board update ${cliPackageVersion() ?? ''}\``);
    },
  );

  it.each([
    { name: 'a dev daemon', output: () => reporting('dev') },
    { name: 'no daemon field', output: withoutDaemon },
  ])(
    'T8: one catalog with $name exits 0, names both sides and prints no notice',
    async ({ output }) => {
      const daemon = await daemonAt(await clientCatalogVersion(), output());
      const result = await versionAt(daemon.url);
      expect(result.code, result.stderr).toBe(0);
      expect(result.report).toMatchObject({
        daemon: { version: null },
        match: true,
        sameRelease: null,
        update: 'both',
      });
      expect(result.stderr).toBe('');
    },
  );

  it('T8: one catalog with an equal core and another release exits 0 with a notice naming both sides', async () => {
    const daemon = await daemonAt(await clientCatalogVersion(), reporting(preRelease()));
    const result = await versionAt(daemon.url);
    expect(result.code, result.stderr).toBe(0);
    expect(result.report).toMatchObject({ match: true, sameRelease: false, update: 'both' });
    const lines = notices(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('update this CLI');
    expect(lines[0]).toContain('update the daemon');
    expect(warnings(result.stderr)).toEqual([]);
  });

  it('T9: a catalog command against an older daemon with another catalog warns to update the daemon and keeps its result', async () => {
    const daemon = await daemonAt(otherCatalog, reporting('0.0.0'));
    const result = await boardVersion(
      { BOARD_HOME: boardHome(), BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'token' },
      ['status', '--json'],
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(reporting('0.0.0'));
    const lines = warnings(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('update the daemon');
    expect(lines[0]).toContain(`board update ${cliPackageVersion() ?? ''}\``);
    expect(lines[0]).not.toContain('update this CLI');
  });

  it('T10: an unreachable daemon, no address, a refused read and no identity fail with empty stdout', async () => {
    const closed = await fakeDaemon({ version: otherCatalog });
    await closed.close();
    const unreachable = await versionAt(closed.url);
    expect(unreachable.code).toBe(3);
    expect(unreachable.stdout).toBe('');
    expect(errorCode(unreachable.stderr)).toBe('daemon_unavailable');

    const unconfigured = await boardVersion({ BOARD_HOME: boardHome(), BOARD_TOKEN: 'token' });
    expect(unconfigured.code).toBe(4);
    expect(unconfigured.stdout).toBe('');
    expect(errorCode(unconfigured.stderr)).toBe('config');

    const refusing = await daemonAt(await clientCatalogVersion(), undefined);
    refusing.state.problem = 'forbidden';
    const refused = await versionAt(refusing.url);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe('');
    expect(errorCode(refused.stderr)).toBe('forbidden');

    const anonymous = await fakeDaemon({ version: otherCatalog });
    const missing = await boardVersion({
      BOARD_HOME: boardHome(),
      BOARD_DAEMON_URL: anonymous.url,
    });
    expect(missing.code).toBe(4);
    expect(missing.stdout).toBe('');
    expect(errorCode(missing.stderr)).toBe('identity_missing');
    expect(anonymous.log).toEqual([]);
  });

  it('T11: reads the daemon release from a status.get value this client cannot parse strictly', async () => {
    const [task] = statusExample.tasks;
    if (task === undefined) throw new Error('the status.get example has no task');
    const daemon = await daemonAt(await clientCatalogVersion(), {
      ...statusExample,
      extra: 1,
      daemon: { ...statusExample.daemon, build: 'x' },
      tasks: [{ ...task, column: 'later-column' }],
    });
    const result = await versionAt(daemon.url);
    expect(result.code, result.stderr).toBe(0);
    expect(result.report?.daemon.version).toBe('0.4.0');
    expect(daemon.log).toEqual([schemaGet, statusPost]);
  });
});
