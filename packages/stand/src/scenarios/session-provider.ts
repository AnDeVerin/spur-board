// A session provider next to Spur: the stand-remote project takes its sessions from the fake
// provider, and its session leads the flow task in Dev.
import { flow, ISSUE, REPO, STEP_MS } from './dispatcher.ts';
import {
  openIssues,
  PROVIDER_BASE_URL,
  PROVIDER_PROJECT,
  settledUnless,
  STAND_SPUR_PROJECTS,
} from './helpers.ts';
import type { Scenario, ScenarioFakes } from './index.ts';

const SESSION = 'prov-1';

/** The texts the fake provider received for `session`. */
async function providerSends(fakes: ScenarioFakes, session: string): Promise<string[]> {
  const { sends } = (await fakes.provider('inspect')) as {
    sends: { session: string; message: string }[];
  };
  return sends.filter((send) => send.session === session).map(({ message }) => message);
}

export const sessionProvider: Scenario = {
  name: 'session-provider',
  summary: `Provider session ${SESSION} of ${PROVIDER_PROJECT} links ${ISSUE} by board-worker: Dev with its turn, rung at the provider.`,
  config: {
    adapters: {
      sessionSources: [
        {
          name: 'provider',
          baseUrl: PROVIDER_BASE_URL,
          idPrefix: 'prov-',
          intervalMs: 2_000,
          allowPlainHttp: true,
        },
      ],
    },
    stand: {
      ...flow().stand,
      spurProjects: [
        ...STAND_SPUR_PROJECTS,
        { name: PROVIDER_PROJECT, role: 'worker', sessionSource: 'provider' },
      ],
    },
  },
  async seed(board, fakes) {
    await openIssues(fakes, 1);
    await board.poll();
    await fakes.provider('session', {
      id: SESSION,
      project: PROVIDER_PROJECT,
      state: 'waiting',
      links: [{ label: 'board-worker', url: `https://github.com/${REPO}/issues/1` }],
    });
    await board.poll();
    await board.until(
      `the Dev ring to ${SESSION}`,
      STEP_MS,
      async () => (await providerSends(fakes, SESSION)).length > 0,
    );
    return { tasks: { remote: ISSUE }, sessions: { remote: SESSION } };
  },
  // The fake's send log is not part of a snapshot, so a restored stand is checked by the board.
  async settled({ board }) {
    const { tasks } = await board.call('operator', 'status.get', { project: 'stand' });
    const column = tasks.find(({ key }) => key === ISSUE)?.column;
    const { turn, sessions } = await board.call('operator', 'task.get', { task: ISSUE });
    return settledUnless([
      ...(column === 'dev' ? [] : [`${ISSUE} is in ${column ?? 'no column'}`]),
      ...(turn?.column === 'dev' && turn.addressee === 'worker' ? [] : ['no open Dev turn']),
      ...(sessions?.some(({ id, source }) => id === SESSION && source === 'sessions:provider') ===
      true
        ? []
        : [`${SESSION} is not a provider session of ${ISSUE}`]),
    ]);
  },
};
