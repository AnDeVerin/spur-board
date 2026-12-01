import { configSchema } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { projectForKey, reviewsProjectForKey, taskUrl } from '../../src/app/board-utils.ts';
import { storedKey } from '../../src/app/membership.ts';
import type { Row } from '../../src/store/schema.ts';

// How a task key names a project: tracker forms through `projectForKey`, and the short key of a
// reviewed repo through `reviewsProjectForKey`, which only `storedKey` falls back to.

const jira = (id: string, repos: string[], reviews: boolean) => ({
  id,
  tracker: {
    type: 'jira',
    baseUrl: 'https://jira.example.test',
    jql: `project = ${id.toUpperCase()}`,
    doneStatuses: ['Done'],
    readyStatuses: ['Ready'],
    projectKeys: [id.toUpperCase()],
  },
  repos,
  operatorGithubLogin: 'operator',
  ...(reviews ? { flows: { reviews: { mode: 'shadow' } } } : {}),
});

const config = configSchema.parse({
  projects: [
    jira('web', ['O/X', 'o/shared'], true),
    jira('api', ['o/shared'], true),
    jira('ops', ['o/plain'], false),
    {
      id: 'gh',
      tracker: { type: 'github-issues', repo: 'p/y', label: 'board' },
      repos: ['p/y'],
      operatorGithubLogin: 'operator',
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});

/** `config` with the github-issues project tracking `p/x`, which takes the short key `x#12`. */
const tracked = configSchema.parse({
  ...config,
  projects: config.projects.map((project) =>
    project.id === 'gh'
      ? {
          ...project,
          tracker: { type: 'github-issues', repo: 'p/x', label: 'board' },
          repos: ['p/x'],
        }
      : project,
  ),
});

const task = (patch: Partial<Row<'task'>>) =>
  ({ project: 'web', key: 'O/X#12', ...patch }) as Row<'task'>;

describe('task keys', () => {
  it.each([
    ['o/x#12', 'web', 'O/X'],
    ['x#12', 'web', 'O/X'],
    ['O/X#12', 'web', 'O/X'],
    ['o/shared#12', null, null],
    ['shared#12', null, null],
    ['o/plain#12', null, null],
    ['WEB-12', null, null],
  ])('reviewsProjectForKey(%s) is project %s, repo %s', (key, project, repo) => {
    const found = reviewsProjectForKey(config, key);
    expect(found === null ? [null, null] : [found.project.id, found.repo]).toEqual([project, repo]);
  });

  it.each([
    ['o/x#12', null],
    ['x#12', null],
    ['WEB-12', 'web'],
    ['p/y#12', 'gh'],
  ])('projectForKey(%s) stays tracker-only: %s', (key, project) => {
    expect(projectForKey(config, key)?.id ?? null).toBe(project);
  });

  it.each([
    [config, 'x#12', 'O/X#12'],
    [config, 'o/x#12', 'o/x#12'],
    [config, 'y#12', 'p/y#12'],
    [config, 'WEB-12', 'WEB-12'],
    [tracked, 'x#12', 'p/x#12'],
  ])('storedKey of %#: %s is %s', (boardConfig, key, stored) => {
    expect(storedKey(boardConfig, key)).toBe(stored);
  });

  it('storedKey keeps the tracker error for a short key nothing takes', () => {
    expect(() => storedKey(config, 'shared#12')).toThrow('not_found');
  });

  it('storedKey keeps the tracker error for a short key two trackers take', () => {
    const issues = (id: string, repo: string) => ({
      id,
      tracker: { type: 'github-issues', repo, label: 'board' },
      repos: [repo],
      operatorGithubLogin: 'operator',
    });
    const ambiguous = configSchema.parse({
      ...config,
      projects: [issues('a', 'a/web'), issues('b', 'b/web'), jira('c', ['c/web'], true)],
    });
    expect(reviewsProjectForKey(ambiguous, 'web#12')?.repo).toBe('c/web');
    expect(() => storedKey(ambiguous, 'web#12')).toThrow('not_found');
  });

  it.each([
    [task({ tracker_kind: 'pr' }), 'https://github.com/O/X/pull/12'],
    [
      task({ tracker_kind: 'github-issues', project: 'gh', key: 'p/y#3' }),
      'https://github.com/p/y/issues/3',
    ],
    [task({ tracker_kind: 'jira', key: 'WEB-3' }), 'https://jira.example.test/browse/WEB-3'],
  ])('taskUrl of %#', (row, url) => {
    expect(taskUrl(row, config)).toBe(url);
  });
});
