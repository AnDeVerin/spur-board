// One Spur project in two board projects with a role in each: `stand-curator` is the board-wide
// operator, and the `stand` project lists it as its curator, so there it holds only that role and
// binds Product Review; `stand-jira`, served by it as operator, has a curator of its own and a
// dispatcher on, with STAND-1 in Dev.
import { A, begin, openPr, REPO, submit, take } from './dispatcher.ts';
import {
  issueKey,
  jiraKey,
  openJiraIssues,
  sendsTo,
  settledUnless,
  STAND_SPUR_PROJECTS,
} from './helpers.ts';
import type { Board, Scenario, ScenarioEntities } from './index.ts';

const QUESTION = 'Which locale should the export use?';
const ESCALATED = 'May the export drop the legacy column?';
const NOTE = 'The operator owns the export format.';
const REVIEW = 'product-review: no_review_on_head';
const STEP_MS = 20_000;
const JIRA_WORKER = 'stand-jira-worker';

/** The column of STAND-1 in stand-jira, if the board has it yet. */
async function jiraColumn(board: Board): Promise<string | undefined> {
  const { tasks } = await board.call('operator', 'status.get', { project: 'stand-jira' });
  return tasks.find((task) => task.key === jiraKey(1))?.column;
}

/** The curator's open Product Review turn on issue 1, if any. */
async function curatorTurn(board: Board): Promise<string | undefined> {
  const { turns } = await board.call('curator', 'inbox.get', {});
  return turns.find((turn) => turn.task === issueKey(1) && turn.reason === REVIEW)?.id;
}

/** The problems of the block the entities name under `name` against an open block to `to`. */
async function openBlockTo(
  board: Board,
  entities: ScenarioEntities,
  name: string,
  to: 'curator' | 'operator',
): Promise<string[]> {
  const task = entities.tasks?.[name];
  const id = entities.blocks?.[name];
  if (task === undefined || id === undefined) return [`the entities name no ${name} block`];
  const { blocks } = await board.call('operator', 'task.get', { task });
  const block = blocks.find((candidate) => candidate.id === id);
  if (block === undefined) return [`block ${id} is missing`];
  return [
    ...(block.state === 'open' ? [] : [`block ${id} is ${block.state}`]),
    ...(block.addressee === to ? [] : [`block ${id} is addressed to ${block.addressee}`]),
  ];
}

export const curatorAcrossProjects: Scenario = {
  name: 'curator-across-projects',
  summary:
    'stand-curator is the board-wide operator and the stand curator: Product Review on issue 1, a question on issue 2, an escalated one on issue 3, STAND-1 in the stand-jira Dev column.',
  config: {
    spurProjects: [{ name: 'stand-curator', role: 'operator' }],
    stand: {
      columns: [
        { id: 'todo' },
        { id: 'dev' },
        { id: 'product-review', orchestrator: 'stand-curator' },
        { id: 'ready-to-merge', orchestrator: 'operator' },
        { id: 'done' },
      ],
      dispatcher: { mode: 'on' },
      spurProjects: [...STAND_SPUR_PROJECTS, { name: 'stand-curator', role: 'curator' }],
    },
    standJira: {
      dispatcher: { mode: 'on' },
      spurProjects: [{ name: 'stand-jira-curator', role: 'curator' }],
    },
  },
  async seed(board, fakes) {
    await fakes.spur('session', { id: board.roles.worker, state: 'waiting' });
    await fakes.spur('session', { id: board.roles.curator, state: 'waiting' });
    const dev = await begin(board, fakes);
    await take(board, 'worker', dev.id);
    await openPr(board, fakes);
    await submit(board, 'worker', dev.id, A);
    await board.until('the curator Product Review turn rung', STEP_MS, async () => {
      const turn = await curatorTurn(board);
      return (
        turn !== undefined &&
        (await sendsTo(fakes, board.roles.curator, `turn ${turn}:`)).length > 0
      );
    });

    for (const number of [2, 3])
      await fakes.github('issue-open', {
        repo: REPO,
        number,
        title: `Stand issue ${String(number)}`,
      });
    await board.poll();
    const { block: question } = await board.call(
      'worker',
      'block.ask',
      { task: issueKey(2), text: QUESTION },
      'curator-across-projects-question',
    );
    await board.until(
      'the question rung to the curator',
      STEP_MS,
      async () => (await sendsTo(fakes, board.roles.curator, `block ${question.id}:`)).length > 0,
    );
    const { block: escalated } = await board.call(
      'worker',
      'block.ask',
      { task: issueKey(3), text: ESCALATED },
      'curator-across-projects-escalated',
    );
    await board.call(
      'curator',
      'block.escalate',
      { block: escalated.id, note: NOTE },
      'curator-across-projects-escalate',
    );

    // A worker linked to STAND-1 puts it in Dev, so that column's help names stand-jira's curator.
    await openJiraIssues(fakes, 1);
    await board.poll();
    await fakes.spur('session', { id: JIRA_WORKER, project: 'stand-worker', state: 'waiting' });
    await board.call('operator', 'link.add', {
      mode: 'session',
      task: jiraKey(1),
      session: JIRA_WORKER,
      reason: 'Stand curator across projects',
    });
    await board.poll();
    await board.until(
      `${jiraKey(1)} in dev`,
      STEP_MS,
      async () => (await jiraColumn(board)) === 'dev',
    );
    await board.wait('outbox-drained');
    return {
      tasks: {
        review: issueKey(1),
        question: issueKey(2),
        escalated: issueKey(3),
        jira: jiraKey(1),
      },
      blocks: { question: question.id, escalated: escalated.id },
      sessions: {
        worker: board.roles.worker,
        curator: board.roles.curator,
        jiraWorker: JIRA_WORKER,
      },
    };
  },
  async settled({ board, fakes, entities }) {
    const { messages } = await fakes.slack.outbox();
    const jira = await jiraColumn(board);
    return settledUnless([
      ...(await openBlockTo(board, entities, 'question', 'curator')),
      ...(await openBlockTo(board, entities, 'escalated', 'operator')),
      ...(messages.some((message) => message.text.includes(ESCALATED))
        ? []
        : ['the fake Slack holds no escalated question']),
      ...((await curatorTurn(board)) === undefined
        ? [`the curator inbox lists no ${REVIEW} turn on ${issueKey(1)}`]
        : []),
      ...(jira === 'dev' ? [] : [`${jiraKey(1)} is in ${jira ?? 'no column'}, not dev`]),
    ]);
  },
};
