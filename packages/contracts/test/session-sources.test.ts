import { describe, expect, it } from 'vitest';
import {
  BOARD_VERSION_HEADER,
  acceptsSession,
  configSchema,
  isRemoteAgentCredential,
  isSessionSource,
  projectSessionSource,
  sessionSource,
  sessionSourceForId,
  sessionSourceHeaders,
  sessionSourceAgentSecret,
  sessionSourceAgentSecretKey,
  sessionSourceRedirectScope,
  sessionSourceName,
  sessionSourceTokenKey,
  sessionSources,
} from '../src/index.ts';

describe('session sources', () => {
  const adapters = {
    spur: { baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 },
    sessionSources: [],
    github: { intervalMs: 60_000 },
    githubIssues: { intervalMs: 120_000 },
    jira: { intervalMs: 120_000 },
  };

  /** A config with extra source `provider` (`prov-`) and Spur projects `remote` on it, `local` on Spur. */
  const config = configSchema.parse({
    adapters: {
      sessionSources: [
        { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' },
        { name: 'far', baseUrl: 'http://127.0.0.1:4411', idPrefix: 'far-', intervalMs: 5000 },
      ],
    },
    projects: [
      {
        id: 'web',
        tracker: { type: 'github-issues', repo: 'example-org/board' },
        repos: ['example-org/board'],
        operatorGithubLogin: 'octocat',
        spurProjects: [
          { name: 'remote', role: 'worker', sessionSource: 'provider' },
          { name: 'local', role: 'worker' },
        ],
      },
    ],
    spurProjects: [
      { name: 'orch', role: 'orchestrator', columns: ['review'], sessionSource: 'far' },
    ],
    digest: { tz: 'Europe/Berlin' },
  });
  /** `config` with every extra source at `auth: none`. */
  const none = {
    adapters: {
      ...config.adapters,
      sessionSources: config.adapters.sessionSources.map((source) => ({
        ...source,
        auth: 'none' as const,
      })),
    },
  };

  it('lists the one Spur session source with its address and interval', () => {
    const only = { id: 'spur', baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 };
    expect(sessionSources({ adapters })).toEqual([only]);
    expect(sessionSource({ adapters }, 'spur')).toEqual(only);
    expect(sessionSource({ adapters }, 'jira:p')).toBeUndefined();
  });

  it('appends the extra sources in config order', () => {
    expect(sessionSources(config).map((source) => source.id)).toEqual([
      'spur',
      'sessions:provider',
      'sessions:far',
    ]);
    expect(sessionSource(config, 'sessions:far')).toEqual({
      id: 'sessions:far',
      baseUrl: 'http://127.0.0.1:4411',
      intervalMs: 5000,
      name: 'far',
      idPrefix: 'far-',
    });
  });

  it('tells session sources from tracker and pull request sources', () => {
    expect(isSessionSource('spur')).toBe(true);
    expect(isSessionSource('sessions:provider')).toBe(true);
    for (const id of ['github:p:o/r', 'jira:p', 'github-issues:p:o/r', 'github-project:p:o/1']) {
      expect(isSessionSource(id)).toBe(false);
    }
  });

  it('gives a session id to the source of its prefix, else to Spur', () => {
    expect(sessionSourceForId(config, 'prov-1')).toBe('sessions:provider');
    expect(sessionSourceForId(config, 'far-1')).toBe('sessions:far');
    expect(sessionSourceForId(config, 'worker-1')).toBe('spur');
    expect(sessionSourceForId({ adapters }, 'prov-1')).toBe('spur');
  });

  it('reads the source of a Spur project from project and top-level entries', () => {
    expect(projectSessionSource(config, 'remote')).toBe('sessions:provider');
    expect(projectSessionSource(config, 'local')).toBe('spur');
    expect(projectSessionSource(config, 'orch')).toBe('sessions:far');
    expect(projectSessionSource(config, 'unlisted')).toBeUndefined();
  });

  it.each([
    ['sessions:provider', 'prov-1', 'remote', true],
    ['sessions:provider', 'prov-1', 'local', false],
    ['sessions:provider', 'prov-1', 'unlisted', false],
    ['sessions:provider', 'worker-1', 'remote', false],
    ['spur', 'worker-1', 'local', true],
    ['spur', 'worker-1', 'unlisted', true],
    ['spur', 'worker-1', 'remote', false],
    ['spur', 'prov-1', 'local', false],
  ])('source %s accepts session %s of project %s: %s', (source, id, project, accepted) => {
    expect(acceptsSession(config, source, { id, project })).toBe(accepted);
  });

  it('names the token key of a source from its name', () => {
    expect(sessionSourceTokenKey('my-remote')).toBe('SESSION_SOURCE_TOKEN_MY_REMOTE');
    expect(sessionSourceTokenKey('provider')).toBe('SESSION_SOURCE_TOKEN_PROVIDER');
  });

  it('names the agent secret key of a source from its name', () => {
    expect(sessionSourceAgentSecretKey('my-remote')).toBe('SESSION_SOURCE_AGENT_SECRET_MY_REMOTE');
  });

  it.each([
    ['sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA', true],
    ['sbra_a.b', true],
    ['sbra_.mac', false],
    ['sbra_id.', false],
    ['sbra_', false],
    [`sbra_${'A'.repeat(38)}`, false],
    ['prov-1.mac', false],
    ['', false],
  ])('detects %j as a remote agent credential: %s', (value, expected) => {
    expect(isRemoteAgentCredential(value)).toBe(expected);
  });

  it('gives a usable agent secret and names the key and reason, never the value, otherwise', () => {
    const secret = 's'.repeat(32);
    const token = 't'.repeat(32);
    expect(
      sessionSourceAgentSecret(config, 'sessions:provider', {
        SESSION_SOURCE_AGENT_SECRET_PROVIDER: secret,
        SESSION_SOURCE_TOKEN_PROVIDER: token,
      }),
    ).toEqual({ ok: true, value: secret });
    const cases: [Record<string, string>, string][] = [
      [{}, 'SESSION_SOURCE_AGENT_SECRET_PROVIDER is not set in secrets.env'],
      [
        { SESSION_SOURCE_AGENT_SECRET_PROVIDER: 'u'.repeat(31) },
        'SESSION_SOURCE_AGENT_SECRET_PROVIDER in secrets.env is shorter than 32 characters',
      ],
      [
        { SESSION_SOURCE_AGENT_SECRET_PROVIDER: `${'v'.repeat(16)} ${'v'.repeat(16)}` },
        'SESSION_SOURCE_AGENT_SECRET_PROVIDER in secrets.env contains whitespace',
      ],
      [
        { SESSION_SOURCE_AGENT_SECRET_PROVIDER: token, SESSION_SOURCE_TOKEN_PROVIDER: token },
        'SESSION_SOURCE_AGENT_SECRET_PROVIDER in secrets.env equals SESSION_SOURCE_TOKEN_PROVIDER',
      ],
    ];
    for (const [secrets, error] of cases) {
      const result = sessionSourceAgentSecret(config, 'sessions:provider', secrets);
      expect(result).toEqual({ ok: false, error });
      for (const value of Object.values(secrets))
        expect(JSON.stringify(result)).not.toContain(value.slice(0, 16));
    }
    expect(
      sessionSourceAgentSecret(config, 'spur', { SESSION_SOURCE_AGENT_SECRET_SPUR: secret }).ok,
    ).toBe(false);
    expect(sessionSourceAgentSecret(config, 'sessions:gone', {}).ok).toBe(false);
  });

  it('gives a token source its own Bearer header and Spur or auth none no header', () => {
    const token = 'a'.repeat(32);
    const secrets = {
      SESSION_SOURCE_TOKEN_PROVIDER: token,
      SESSION_SOURCE_TOKEN_FAR: 'b'.repeat(40),
    };
    expect(sessionSourceHeaders(config, 'spur', secrets, undefined)).toEqual({
      ok: true,
      value: {},
    });
    expect(sessionSourceHeaders(config, 'sessions:provider', secrets, undefined)).toEqual({
      ok: true,
      value: { Authorization: `Bearer ${token}` },
    });
    expect(sessionSourceHeaders(none, 'sessions:provider', secrets, undefined)).toEqual({
      ok: true,
      value: {},
    });
  });

  it('names the board release to every provider, with or without a token, and never to Spur', () => {
    const token = 'a'.repeat(32);
    const secrets = { SESSION_SOURCE_TOKEN_PROVIDER: token };
    expect(BOARD_VERSION_HEADER).toBe('x-board-version');
    expect(sessionSourceHeaders(config, 'spur', secrets, '1.2.3')).toEqual({ ok: true, value: {} });
    expect(sessionSourceHeaders(config, 'sessions:provider', secrets, '1.2.3')).toEqual({
      ok: true,
      value: { Authorization: `Bearer ${token}`, 'x-board-version': '1.2.3' },
    });
    expect(sessionSourceHeaders(none, 'sessions:provider', {}, '1.2.3')).toEqual({
      ok: true,
      value: { 'x-board-version': '1.2.3' },
    });
    expect(sessionSourceHeaders(config, 'sessions:provider', {}, '1.2.3')).toEqual({
      ok: false,
      error: 'SESSION_SOURCE_TOKEN_PROVIDER is not set in secrets.env',
    });
  });

  it('refuses a missing or short token naming the key, not the value', () => {
    const short = 'c'.repeat(31);
    expect(sessionSourceHeaders(config, 'sessions:provider', {}, undefined)).toEqual({
      ok: false,
      error: 'SESSION_SOURCE_TOKEN_PROVIDER is not set in secrets.env',
    });
    const result = sessionSourceHeaders(
      config,
      'sessions:provider',
      { SESSION_SOURCE_TOKEN_PROVIDER: short },
      '1.2.3',
    );
    expect(result).toEqual({
      ok: false,
      error: 'SESSION_SOURCE_TOKEN_PROVIDER in secrets.env is shorter than 32 characters',
    });
    expect(JSON.stringify(result)).not.toContain(short);
  });

  it.each([
    ['a trailing space', `${'d'.repeat(32)} `],
    ['a leading space', ` ${'d'.repeat(32)}`],
    ['an inner tab', `${'d'.repeat(16)}\t${'d'.repeat(16)}`],
  ])('refuses a token with %s, naming the key, not the value', (_name, token) => {
    const result = sessionSourceHeaders(
      config,
      'sessions:provider',
      { SESSION_SOURCE_TOKEN_PROVIDER: token },
      '1.2.3',
    );
    expect(result).toEqual({
      ok: false,
      error: 'SESSION_SOURCE_TOKEN_PROVIDER in secrets.env contains whitespace',
    });
    expect(JSON.stringify(result)).not.toContain('d'.repeat(16));
  });

  it('scopes the redirects of a token source and refuses deeper mounts of other sources', () => {
    const mounted = {
      adapters: {
        ...config.adapters,
        sessionSources: [
          {
            name: 'outer',
            baseUrl: 'http://h.test/api',
            idPrefix: 'o-',
            intervalMs: 1,
            auth: 'token' as const,
            allowPlainHttp: true,
          },
          {
            name: 'inner',
            baseUrl: 'http://h.test/api/team/',
            idPrefix: 'i-',
            intervalMs: 1,
            auth: 'token' as const,
            allowPlainHttp: true,
          },
          {
            name: 'open',
            baseUrl: 'http://127.0.0.1:4412',
            idPrefix: 'n-',
            intervalMs: 1,
            auth: 'none' as const,
            allowPlainHttp: false,
          },
        ],
      },
    };
    const outer = sessionSourceRedirectScope(mounted, 'sessions:outer');
    expect(outer?.base.href).toBe('http://h.test/api/');
    expect(outer?.refused.map((url) => url.href)).toEqual(['http://h.test/api/team/']);
    expect(sessionSourceRedirectScope(mounted, 'sessions:inner')?.refused).toEqual([]);
    expect(sessionSourceRedirectScope(mounted, 'sessions:open')).toBeUndefined();
    expect(sessionSourceRedirectScope(mounted, 'spur')).toBeUndefined();
  });

  it('names a source for people', () => {
    expect(sessionSourceName('spur')).toBe('Spur');
    expect(sessionSourceName('sessions:provider')).toBe('provider');
    expect(sessionSourceName('sessions:gone')).toBe('gone');
  });
});
