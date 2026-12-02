import { configSchema } from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { orchestratorSessions, type Store } from '../../src/index.ts';
import { openTempStore } from '../support/store.ts';
import { SLACK_ON } from '../support/config.ts';

// The doctor's orchestrator sessions with the reviews flow: its orchestrator takes agent-review.

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

const project = (id: string, extra: object) => ({
  id,
  tracker: { type: 'github-issues', repo: `o/${id}`, label: 'board' },
  repos: [`o/${id}`],
  operatorGithubLogin: 'operator',
  ...extra,
});

describe('orchestrator sessions', () => {
  it('lists agent-review for the reviews orchestrator, bound in the project or board-wide', async () => {
    const config = configSchema.parse({
      projects: [
        project('alpha', {
          spurProjects: [{ name: 'rev-a', role: 'orchestrator' }],
          flows: { reviews: { orchestrator: 'rev-a' } },
        }),
        // No binding of its own: the board-wide br fills it.
        project('beta', { flows: { reviews: {} } }),
      ],
      spurProjects: [{ name: 'br', role: 'orchestrator', columns: ['review', 'agent-review'] }],
      operator: { slack: 'operator' },
      slack: SLACK_ON,
      digest: { tz: 'UTC' },
    });
    const { store } = openTempStore('board-reviews-orchestrator-');
    stores.push(store);
    const entry = (name: string, orchestrator: string, columns: string[]) => ({
      project: name,
      orchestrator,
      source: orchestrator === 'br' ? 'board-wide' : 'project',
      session: null,
      columns,
    });
    expect(await orchestratorSessions(store.db, config)).toEqual([
      entry('alpha', 'rev-a', ['agent-review']),
      entry('alpha', 'br', ['review']),
      entry('beta', 'br', ['review', 'agent-review']),
    ]);
  });
});
