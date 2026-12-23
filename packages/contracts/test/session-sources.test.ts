import { describe, expect, it } from 'vitest';
import { isSessionSource, sessionSource, sessionSources } from '../src/index.ts';

describe('session sources', () => {
  const adapters = {
    spur: { baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 },
    github: { intervalMs: 60_000 },
    githubIssues: { intervalMs: 120_000 },
    jira: { intervalMs: 120_000 },
  };

  it('lists the one Spur session source with its address and interval', () => {
    const only = { id: 'spur', baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 };
    expect(sessionSources({ adapters })).toEqual([only]);
    expect(sessionSource({ adapters }, 'spur')).toEqual(only);
    expect(sessionSource({ adapters }, 'jira:p')).toBeUndefined();
  });

  it('tells session sources from tracker and pull request sources', () => {
    expect(isSessionSource('spur')).toBe(true);
    for (const id of ['github:p:o/r', 'jira:p', 'github-issues:p:o/r', 'github-project:p:o/1']) {
      expect(isSessionSource(id)).toBe(false);
    }
  });
});
