import { describe, expect, it } from 'vitest';
import {
  acceptsSession,
  configSchema,
  isSessionSource,
  projectSessionSource,
  sessionSource,
  sessionSourceForId,
  sessionSourceName,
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

  it('names a source for people', () => {
    expect(sessionSourceName('spur')).toBe('Spur');
    expect(sessionSourceName('sessions:provider')).toBe('provider');
    expect(sessionSourceName('sessions:gone')).toBe('gone');
  });
});
