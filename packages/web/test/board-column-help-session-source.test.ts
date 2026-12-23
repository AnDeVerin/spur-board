// @vitest-environment happy-dom
// Column help links an executor session to the Spur UI only when Spur owns it: a session with no
// source (an older daemon) or source `spur`. A session provider's session is plain text.
import { describe, expect, it } from 'vitest';
import styles from '../src/board/ColumnHelp.module.css';
import { config, daemon, envelope, policy, policyColumn, row } from './board-fixtures.ts';
import { mount, mountEachTest, one, press, serve, settle, SPUR } from './board-harness.ts';

mountEachTest();

const [projectA] = config.projects;
if (!projectA) throw new Error('fixture config has a project');
const HELP_CONFIG = {
  ...config,
  web: { publicOrigin: null, spurUiOrigin: SPUR },
  projects: [
    {
      ...projectA,
      columns: [
        { id: 'qa', executor: { kind: 'orchestrator', name: 'stand-qa' } },
        { id: 'done', executor: { kind: 'dispatcher', name: null } },
      ],
    },
  ],
};
const answer = (session: Record<string, unknown>) =>
  policy('a', [
    policyColumn('qa', {
      executor: {
        kind: 'orchestrator',
        project: 'stand-qa',
        role: 'orchestrator',
        displayName: 'stand-qa',
        session: { links: [], ...session },
        text: 'A session of stand-qa takes the turn.',
      },
    }),
    policyColumn('done'),
  ]);

/** The session element of the QA help's Who tab, opened on a board whose session is `session`. */
async function helpSession(session: Record<string, unknown>) {
  const d = daemon();
  serve(d, [row('Q-1', 'qa')], HELP_CONFIG);
  d.routes['columns.describe'] = () => Promise.resolve(envelope(answer(session)));
  mount(d);
  await settle();
  press(one('main button[aria-haspopup="dialog"]'), 'click');
  await settle();
  return one(`[role="dialog"] .${styles.session ?? 'missing'}`);
}

describe('column help session source', () => {
  it.each([{}, { source: 'spur' }])('links a Spur session to the Spur UI: %o', async (source) => {
    const session = await helpSession({ id: 's-qa', ...source });
    expect(session.tagName).toBe('A');
    expect(session.getAttribute('href')).toBe(`${SPUR}/sessions/s-qa`);
  });

  it('shows a session provider session as plain text with the term icon', async () => {
    const session = await helpSession({ id: 'prov-1', source: 'sessions:provider' });
    expect(session.tagName).toBe('SPAN');
    expect(session.getAttribute('href')).toBeNull();
    expect(session.textContent).toBe('prov-1');
    expect(session.querySelector('svg')).not.toBeNull();
    expect(document.querySelector('[role="dialog"] a[href*="/sessions/"]')).toBeNull();
  });
});
