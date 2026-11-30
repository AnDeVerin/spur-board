import { settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';

const REPO = 'stand-org/board';
const REVIEWER = 'stand-reviewer';

/**
 * The stand project with the reviews flow, reviewer stand-reviewer. The operator's own PR, with
 * green checks, is requested from stand-reviewer, reviewed by it on the head, then requested
 * again, so its facts carry two request events and one own review. The board does not discover
 * another author's PR yet (#955), so the PR is the operator's and stays unlinked.
 */
export const reviewRequestEvents: Scenario = {
  name: 'review-request-events',
  summary: `The reviews flow on project stand: unlinked PR ${REPO}#1 holds two review requests to stand-reviewer and its review on the head.`,
  config: { stand: { flows: { reviews: { reviewerLogin: REVIEWER } } } },
  async seed(board, fakes) {
    const target = { repo: REPO, number: 1 };
    // `create` requests stand-reviewer and records the request event.
    await fakes.github('create', target);
    await fakes.github('ci-green', target);
    await fakes.github('review', { ...target, author: REVIEWER, state: 'COMMENTED' });
    await fakes.github('request-review', { ...target, reviewer: REVIEWER });
    await board.poll();
    return { prs: { reviewed: `${REPO}#1` } };
  },
  async settled({ board }) {
    const polled = await board.check('sources-polled');
    if (!polled.ok) return polled;
    // Only the detailed status carries an unlinked PR's facts.
    const { unlinkedPrs } = await board.call('operator', 'status.get', { detail: true });
    const pr = unlinkedPrs.find((entry) => entry.repo === REPO && entry.number === 1);
    const requested = pr?.requestEvents?.filter((event) => event.type === 'requested') ?? [];
    return settledUnless([
      ...(pr === undefined ? [`${REPO}#1 not observed`] : []),
      ...(requested.length === 2 ? [] : [`${String(requested.length)} requested events, not 2`]),
      ...(pr?.ownReviews?.length === 1 ? [] : ['no single own review']),
    ]);
  },
};
