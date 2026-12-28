// Two session sources, each with its own board project: the stand project works with Spur, and
// stand-jira's worker project stand-remote takes its sessions from the fake provider while its
// curator stays on Spur. A test blinds one source and checks that the other project goes on.
// `mixedWorkerSources` puts both sources in one board project: a Spur worker project, a provider
// worker project and a Spur curator.
import { A, awaitTurn, flow, ISSUE, openPr, REPO, STEP_MS, submit, take } from './dispatcher.ts';
import {
  issueKey,
  jiraKey,
  openIssues,
  openJiraIssues,
  PROVIDER_BASE_URL,
  PROVIDER_PROJECT,
  sendsTo,
  settledUnless,
  STAND_CURATOR,
  STAND_SPUR_PROJECTS,
} from './helpers.ts';
import type { Board, Scenario, ScenarioFakes } from './index.ts';

const QUESTION = 'Which field holds the export date?';
const JIRA_BASE = 'https://jira.stand.invalid';
/** The fake provider as source `sessions:provider`, read every second. */
const PROVIDER_ADAPTERS = {
  sessionSources: [
    {
      name: 'provider',
      baseUrl: PROVIDER_BASE_URL,
      idPrefix: 'prov-',
      intervalMs: 1_000,
      allowPlainHttp: true,
    },
  ],
};

/** The texts the fake provider received for `session`. */
async function providerSends(fakes: ScenarioFakes, session: string): Promise<string[]> {
  const { sends } = (await fakes.provider('inspect')) as {
    sends: { session: string; message: string }[];
  };
  return sends.filter((send) => send.session === session).map(({ message }) => message);
}

/** The column and open turn of `task`, from task.get. */
async function taskState(board: Board, task: string) {
  const view = await board.call('operator', 'task.get', { task });
  return { column: view.task.column, turn: view.turn };
}

const twoSessionSources: Scenario = {
  name: 'two-session-sources',
  summary: `Spur serves the stand project (${ISSUE} in Review), the fake provider stand-jira's workers (${jiraKey(1)} in Dev for prov-1, which asked the Spur curator a question).`,
  config: {
    adapters: PROVIDER_ADAPTERS,
    stand: { ...flow().stand, spurProjects: [...STAND_SPUR_PROJECTS] },
    standJira: {
      dispatcher: { mode: 'on' },
      spurProjects: [
        { name: PROVIDER_PROJECT, role: 'worker', sessionSource: 'provider' },
        { name: 'stand-curator', role: 'curator' },
      ],
    },
  },
  async seed(board, fakes) {
    await openIssues(fakes, 3);
    await openJiraIssues(fakes, 2);
    await board.poll();
    // Issue 1 goes to Review, where the conductor holds the turn.
    await board.call('operator', 'link.add', {
      mode: 'session',
      task: ISSUE,
      session: board.roles.worker,
      reason: 'Stand two session sources',
    });
    await board.poll();
    const dev = await awaitTurn(board, 'worker', 'dev: no_pr');
    await take(board, 'worker', dev.id);
    await openPr(board, fakes);
    await submit(board, 'worker', dev.id, A);
    await awaitTurn(board, 'orchestrator', 'review: no_review_on_head');
    // A free Spur worker, a provider worker on STAND-1 and a free provider worker.
    await fakes.spur('session', { id: 'spur-2', project: 'stand-worker', state: 'waiting' });
    await fakes.provider('session', {
      id: 'prov-1',
      project: PROVIDER_PROJECT,
      state: 'waiting',
      links: [{ label: 'board-worker', url: `${JIRA_BASE}/browse/${jiraKey(1)}` }],
    });
    await fakes.provider('session', { id: 'prov-2', project: PROVIDER_PROJECT, state: 'waiting' });
    await fakes.spur('session', { id: board.roles.curator, state: 'working' });
    await board.poll();
    await board.until(`the ${jiraKey(1)} Dev ring to prov-1`, STEP_MS, async () =>
      (await providerSends(fakes, 'prov-1')).some((text) => text.includes(`${jiraKey(1)} turn T`)),
    );
    // prov-1 asks the curator, who is mid-turn, so the ring waits.
    const response = await fetch(`${board.listeners.daemonUrl}/v1/ops/block.ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board-session': 'prov-1' },
      body: JSON.stringify({
        input: { task: jiraKey(1), text: QUESTION },
        key: 'two-session-sources-question',
      }),
    });
    if (!response.ok)
      throw new Error(
        `block.ask as prov-1 answered ${String(response.status)}: ${await response.text()}`,
      );
    const { value } = (await response.json()) as { value: { block: { id: string } } };
    await board.wait('outbox-drained');
    return {
      tasks: {
        spur: ISSUE,
        done: issueKey(2),
        free: issueKey(3),
        remote: jiraKey(1),
        held: jiraKey(2),
      },
      prs: { spur: `${REPO}#1` },
      blocks: { question: value.block.id },
      sessions: {
        worker: board.roles.worker,
        conductor: board.roles.orchestrator,
        curator: board.roles.curator,
        spur: 'spur-2',
        remote: 'prov-1',
        free: 'prov-2',
      },
      sources: { spur: 'spur', provider: 'sessions:provider' },
    };
  },
  async settled({ board, fakes, entities }) {
    const problems: string[] = [];
    const review = await taskState(board, ISSUE);
    if (review.column !== 'review' || review.turn?.addressee !== 'orchestrator:review')
      problems.push(`${ISSUE} is in ${review.column} with no conductor turn`);
    for (const task of [issueKey(2), issueKey(3), jiraKey(2)]) {
      const state = await taskState(board, task);
      if (state.column !== 'todo' || state.turn !== null)
        problems.push(`${task} is in ${state.column}${state.turn === null ? '' : ' with a turn'}`);
    }
    const remote = await taskState(board, jiraKey(1));
    if (remote.column !== 'dev' || remote.turn?.addressee !== 'worker')
      problems.push(`${jiraKey(1)} is in ${remote.column} with no Dev turn`);
    const question = entities.blocks?.['question'];
    const { blocks } = await board.call('operator', 'task.get', { task: jiraKey(1) });
    if (blocks.find((block) => block.id === question)?.state !== 'open')
      problems.push(`question ${question ?? 'block'} is not open`);
    if ((await sendsTo(fakes, board.roles.curator, `${jiraKey(1)} block B`)).length > 0)
      problems.push('the question was rung to the working curator');
    return settledUnless(problems);
  },
};

const MIXED = 'Stand mixed worker sources';

const mixedWorkerSources: Scenario = {
  name: 'mixed-worker-sources',
  summary: `One project, workers from two sources: ${ISSUE} in Dev for the Spur worker, ${issueKey(2)} in Dev for provider session prov-1, both rung; a Spur curator.`,
  config: {
    adapters: PROVIDER_ADAPTERS,
    ...flow({}, [
      ...STAND_SPUR_PROJECTS,
      { name: PROVIDER_PROJECT, role: 'worker', sessionSource: 'provider' },
      STAND_CURATOR,
    ]),
  },
  async seed(board, fakes) {
    await openIssues(fakes, 5);
    // A working session holds its rings: the workers and the curator idle.
    for (const id of [board.roles.worker, board.roles.curator])
      await fakes.spur('session', { id, state: 'waiting' });
    await fakes.spur('session', { id: 'spur-2', project: 'stand-worker', state: 'waiting' });
    await board.poll();
    await board.call('operator', 'link.add', {
      mode: 'session',
      task: ISSUE,
      session: board.roles.worker,
      reason: MIXED,
    });
    await fakes.provider('session', {
      id: 'prov-1',
      project: PROVIDER_PROJECT,
      state: 'waiting',
      links: [{ label: 'board-worker', url: `https://github.com/${REPO}/issues/2` }],
    });
    await fakes.provider('session', { id: 'prov-2', project: PROVIDER_PROJECT, state: 'waiting' });
    await board.poll();
    await board.until(`the ${ISSUE} Dev ring to the Spur worker`, STEP_MS, async () => {
      const sent = await sendsTo(fakes, board.roles.worker, `${ISSUE} turn T`);
      return sent.length > 0;
    });
    await board.until(`the ${issueKey(2)} Dev ring to prov-1`, STEP_MS, async () =>
      (await providerSends(fakes, 'prov-1')).some((text) => text.includes(`${issueKey(2)} turn T`)),
    );
    await board.wait('outbox-drained');
    return {
      tasks: {
        spur: ISSUE,
        remote: issueKey(2),
        free: issueKey(3),
        freeRemote: issueKey(4),
        close: issueKey(5),
      },
      sessions: {
        worker: board.roles.worker,
        remote: 'prov-1',
        spur: 'spur-2',
        free: 'prov-2',
        curator: board.roles.curator,
        conductor: board.roles.orchestrator,
      },
      sources: { spur: 'spur', provider: 'sessions:provider' },
    };
  },
  // The fakes' send logs are not part of a snapshot, so a restored stand is checked by the board.
  async settled({ board }) {
    const problems: string[] = [];
    const workers = [
      { task: ISSUE, session: board.roles.worker, source: undefined },
      { task: issueKey(2), session: 'prov-1', source: 'sessions:provider' },
    ];
    for (const { task, session, source } of workers) {
      const view = await board.call('operator', 'task.get', { task });
      if (view.task.column !== 'dev' || view.turn?.addressee !== 'worker')
        problems.push(`${task} is in ${view.task.column} with no Dev turn`);
      if (view.sessions?.some((row) => row.id === session && row.source === source) !== true)
        problems.push(`${session} is not the ${source ?? 'spur'} session of ${task}`);
    }
    for (const number of [3, 4, 5]) {
      const state = await taskState(board, issueKey(number));
      if (state.column !== 'todo' || state.turn !== null)
        problems.push(
          `${issueKey(number)} is in ${state.column}${state.turn === null ? '' : ' with a turn'}`,
        );
    }
    return settledUnless(problems);
  },
};

/** Both scenarios in registry order, one entry in `index.ts`, which is at its line limit. */
export const twoSourceScenarios: readonly Scenario[] = [twoSessionSources, mixedWorkerSources];
