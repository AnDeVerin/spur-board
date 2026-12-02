import { issueKey, openIssues, sendsTo, settledUnless, STAND_SPUR_PROJECTS } from './helpers.ts';
import type { Scenario } from './index.ts';

const REPO = 'stand-org/board';
const REVIEWER = 'stand-reviewer';
const COLLEAGUE = { login: 'stand-colleague' };
const RING_WAIT_MS = 20_000;
const round = `${REPO}#2`;
const merged = `${REPO}#3`;

/**
 * The reviews flow on with stand-qa running agent-review, and stand-curator as the project's
 * curator. Issue #1 is a dev task. Colleague PR #2 asks stand-reviewer for a review: its reviews
 * task opens one agent-review turn, rung to stand-qa only. Colleague PR #3 asks too, is polled,
 * then merged with no review of ours and polled again: its turn closes, and its task ends in done
 * as merged_before_review and stays on the board.
 */
export const reviewRound: Scenario = {
  name: 'review-round',
  summary: `The reviews flow on with stand-qa bound to agent-review: colleague PR ${round} has an open agent-review turn rung to stand-qa and not to the curator; ${merged}, merged before any review of ours, sits in done as merged_before_review; issue ${issueKey(1)} is a dev task.`,
  config: {
    stand: {
      spurProjects: [...STAND_SPUR_PROJECTS, { name: 'stand-curator', role: 'curator' }],
      flows: { reviews: { mode: 'on', reviewerLogin: REVIEWER, orchestrator: 'stand-qa' } },
    },
  },
  async seed(board, fakes) {
    await openIssues(fakes, 1);
    // Idle sessions, so a ring goes out to whoever the turn is addressed to.
    for (const id of [board.roles.worker, board.roles.orchestrator, board.roles.curator])
      await fakes.spur('session', { id, state: 'waiting' });
    // `create` requests stand-reviewer and records the request event.
    for (const number of [2, 3])
      await fakes.github('create', { repo: REPO, number, seed: { author: COLLEAGUE } });
    await board.poll();
    await fakes.github('merge', { repo: REPO, number: 3 });
    await board.poll();
    await board.until(`the ring of ${round} to stand-qa`, RING_WAIT_MS, async () => {
      const sent = await sendsTo(fakes, board.roles.orchestrator, round);
      return sent.length > 0;
    });
    await board.wait('outbox-drained');
    return {
      tasks: { dev: issueKey(1) },
      prs: { round, merged },
      sessions: { orchestrator: board.roles.orchestrator, curator: board.roles.curator },
    };
  },
  async settled({ board, fakes }) {
    const polled = await board.check('sources-polled');
    if (!polled.ok) return polled;
    const { tasks } = await board.call('operator', 'status.get', {});
    const row = (key: string) => tasks.find((task) => task.key === key);
    const { turns } = await board.call('orchestrator', 'inbox.get', {});
    const curatorRings = await sendsTo(fakes, board.roles.curator, `${REPO}#`);
    return settledUnless([
      ...(row(issueKey(1))?.flow === undefined ? [] : [`${issueKey(1)} is no dev task`]),
      ...(row(round)?.column === 'agent-review' ? [] : [`${round} is not in agent-review`]),
      ...(turns.some((turn) => turn.task === round) ? [] : [`stand-qa has no turn on ${round}`]),
      ...(row(merged)?.column === 'done' && row(merged)?.doneReason === 'merged_before_review'
        ? []
        : [`${merged} is not in done as merged_before_review`]),
      ...curatorRings.map((ring) => `the curator was rung: ${ring}`),
    ]);
  },
};
