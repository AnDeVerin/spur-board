import { settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';

const REPO = 'stand-org/board';
const REVIEWER = 'stand-reviewer';

/**
 * A colleague's PR with two review requests to stand-reviewer, one before and one after its
 * review on the head. The flow sets no reviewerLogin, so its reviewer is the operator's
 * stand-agent and discovery does not find the PR: read the request events only through the
 * fake's GraphQL `timelineItems`.
 */
export const reviewRequests: Scenario = {
  name: 'review-requests',
  summary: `A colleague's PR ${REPO}#1: stand-reviewer requested, reviewed on the head, then requested again; no task, no item. The stand project has the reviews flow on.`,
  config: { stand: { flows: { reviews: { mode: 'on' } } } },
  async seed(board, fakes) {
    const target = { repo: REPO, number: 1 };
    await fakes.github('create', {
      ...target,
      seed: { author: { login: 'stand-colleague' }, reviewRequests: [] },
    });
    await fakes.github('request-review', { ...target, reviewer: REVIEWER });
    await fakes.github('review', { ...target, author: REVIEWER, state: 'COMMENTED' });
    await fakes.github('request-review', { ...target, reviewer: REVIEWER });
    await board.poll();
    return { prs: { colleague: `${REPO}#1` } };
  },
  async settled({ board }) {
    const polled = await board.check('sources-polled');
    if (!polled.ok) return polled;
    const { tasks, items } = await board.call('operator', 'status.get', {});
    return settledUnless([
      ...tasks.map((task) => `task ${task.key} exists`),
      ...items.map((item) => `item ${item.key} exists`),
    ]);
  },
};

/** `review-requests` with the stand project's reviews flow in shadow mode. */
export const reviewRequestsShadow: Scenario = {
  ...reviewRequests,
  name: 'review-requests-shadow',
  summary: `As review-requests, with the stand project's reviews flow in shadow mode.`,
  config: { stand: { flows: { reviews: { mode: 'shadow' } } } },
};
