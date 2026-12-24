// An agent on another machine: provider session prov-1 of stand-remote leads the flow task with
// only BOARD_TOKEN, its remote agent credential, through the remote agents listener. It takes the
// Dev turn, asks a question, opens the PR and submits; it never sends x-board-session.
import { randomUUID } from 'node:crypto';
import { remoteAgentCredential } from '@spur-board/core';
import { A, flow, ISSUE, openPr, REPO, STEP_MS } from './dispatcher.ts';
import {
  openIssues,
  PROVIDER_AGENT_SECRET,
  PROVIDER_BASE_URL,
  PROVIDER_PROJECT,
  settledUnless,
} from './helpers.ts';
import type { Board, Scenario } from './index.ts';

const SESSION = 'prov-1';
const ACTOR = `agent:${PROVIDER_PROJECT}/${SESSION}`;
const QUESTION = 'Should the export keep the old column order?';
/** What the provider gives the session: `sbra_prov-1.<mac>`. */
const CREDENTIAL = remoteAgentCredential(PROVIDER_AGENT_SECRET, SESSION);

/** One operation as the remote agent; anything but 200 throws with the answer. */
async function remote(board: Board, id: string, input: object, key?: string): Promise<unknown> {
  const answer = await board.remote(CREDENTIAL, id, input, key);
  if (answer.status !== 200)
    throw new Error(
      `${id} as remote ${SESSION} answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`,
    );
  return answer.body.value;
}

/** The remote agent's open Dev turn on the flow task, from its own inbox. */
async function remoteTurn(board: Board): Promise<string | undefined> {
  const { turns } = (await remote(board, 'inbox.get', {})) as {
    turns: { id: string; task: string; column: string }[];
  };
  return turns.find(({ task, column }) => task === ISSUE && column === 'dev')?.id;
}

export const remoteAgent: Scenario = {
  name: 'remote-agent',
  summary: `Remote provider session ${SESSION} of ${PROVIDER_PROJECT} takes ${ISSUE} through Dev with only its remote agent credential: the task waits in Review, every worker event by ${ACTOR}.`,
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
    remoteAgents: { port: 0 },
    ...flow({}, [
      { name: PROVIDER_PROJECT, role: 'worker', sessionSource: 'provider' },
      { name: 'stand-qa', role: 'orchestrator' },
    ]),
  },
  async seed(board, fakes) {
    await openIssues(fakes, 1);
    await board.poll();
    // The provider publishes the board-worker link itself.
    await fakes.provider('session', {
      id: SESSION,
      project: PROVIDER_PROJECT,
      state: 'waiting',
      links: [{ label: 'board-worker', url: `https://github.com/${REPO}/issues/1` }],
    });
    await board.poll();
    let turn: string | undefined;
    await board.until(`the Dev turn of remote ${SESSION}`, STEP_MS, async () => {
      turn = await remoteTurn(board);
      return turn !== undefined;
    });
    if (turn === undefined) throw new Error(`no Dev turn for remote ${SESSION}`);
    await remote(board, 'inbox.ack', { entries: [{ id: turn }] }, randomUUID());
    const { block } = (await remote(
      board,
      'block.ask',
      { task: ISSUE, text: QUESTION },
      randomUUID(),
    )) as { block: { id: string } };
    await openPr(board, fakes);
    await remote(board, 'task.submit', { turn, sha: A }, randomUUID());
    return {
      tasks: { remote: ISSUE },
      prs: { remote: `${REPO}#1` },
      blocks: { question: block.id },
      items: { turn },
      sessions: { remote: SESSION },
      sources: { provider: 'sessions:provider' },
    };
  },
  async settled({ board }) {
    const problems: string[] = [];
    const { task } = await board.call('operator', 'task.get', { task: ISSUE });
    if (task.column !== 'review') problems.push(`${ISSUE} is in ${task.column}, not review`);
    const { events } = await board.call('operator', 'task.history', { task: ISSUE });
    const agents = events.filter(({ actor }) => actor.startsWith('agent:'));
    if (!agents.some(({ actor }) => actor === ACTOR)) problems.push(`no event by ${ACTOR}`);
    for (const { kind, actor } of agents)
      if (actor !== ACTOR && !actor.startsWith('agent:stand-qa/'))
        problems.push(`${kind} by ${actor}, not ${ACTOR}`);
    return settledUnless(problems);
  },
};
