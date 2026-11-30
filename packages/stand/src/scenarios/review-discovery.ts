import { prSourceId } from '@spur-board/contracts';
import { issueKey, openIssues, settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';

const REPO = 'stand-org/board';
const REVIEWER = 'stand-reviewer';
const COLLEAGUE = { login: 'stand-colleague' };
// The reviewed PR's head, so its review counts as a review on the head.
const HEAD = 'c'.repeat(40);
const HOUR_MS = 3_600_000;

const request = (requestedReviewer: object) => ({ requestedReviewer, asCodeOwner: false });

/**
 * The reviews flow turned on after a poll: the PR source's cursor is a plain time written after
 * five PRs last changed, so only the re-list that a new reviewer selection starts finds them.
 * Colleague PRs #1-#3 ask stand-reviewer for a review (#1 by name, #2 through team Stand-Team,
 * #3 by its own review); #4 asks someone else. #1's branch names task #1, but no link pattern runs
 * on another author's PR, so it has no keys and no link; the operator's #5 links to task #2.
 */
export const reviewDiscovery: Scenario = {
  name: 'review-discovery',
  summary: `The reviews flow on project stand with reviewer ${REVIEWER} and team stand-team, enabled after a poll: colleague PRs ${REPO}#1-#3 are found for review and stay unlinked, #4 asks another reviewer and is not found, and the operator's #5 links to task ${issueKey(2)}.`,
  config: {
    stand: { flows: { reviews: { reviewerLogin: REVIEWER, teams: ['stand-team'] } } },
    // No scheduled poll between the cursor write and the seed's own poll.
    adapters: { github: { intervalMs: 1_800_000 } },
  },
  async seed(board, fakes, clock) {
    await openIssues(fakes, 2);
    const updatedAt = new Date(clock.now() - HOUR_MS).toISOString();
    const colleague = { author: COLLEAGUE, headRefName: 'colleague-work', reviews: [] };
    // Each seed names its requests: `create` otherwise requests stand-reviewer.
    const seeds = [
      {
        ...colleague,
        headRefName: 'stand-1',
        reviewRequests: [request({ __typename: 'User', login: REVIEWER })],
      },
      { ...colleague, reviewRequests: [request({ __typename: 'Team', slug: 'Stand-Team' })] },
      {
        ...colleague,
        reviewRequests: [],
        headRefOid: HEAD,
        // Seeded, since the `review` verb would move updatedAt past the cursor.
        reviews: [
          {
            author: { __typename: 'User', login: REVIEWER },
            state: 'COMMENTED',
            commit: { oid: HEAD },
            submittedAt: updatedAt,
          },
        ],
      },
      { ...colleague, reviewRequests: [request({ __typename: 'User', login: 'someone-else' })] },
      { headRefName: 'stand-2', reviewRequests: [], reviews: [] },
    ];
    for (const [i, seed] of seeds.entries())
      await fakes.github('create', { repo: REPO, number: i + 1, seed: { ...seed, updatedAt } });
    await board.direct(
      'PR source cursor of a poll before the reviews flow: no operation writes a source cursor',
      (db) =>
        db
          .updateTable('source_state')
          .set({ cursor: new Date(clock.now()).toISOString() })
          .where('source', '=', prSourceId('stand', REPO))
          .executeTakeFirstOrThrow(),
    );
    await board.poll();
    return {
      tasks: { keyed: issueKey(1), authored: issueKey(2) },
      prs: {
        requested: `${REPO}#1`,
        team: `${REPO}#2`,
        reviewed: `${REPO}#3`,
        other: `${REPO}#4`,
        own: `${REPO}#5`,
      },
    };
  },
  async settled({ board }) {
    const polled = await board.check('sources-polled');
    if (!polled.ok) return polled;
    const { tasks, unlinkedPrs } = await board.call('operator', 'status.get', { detail: true });
    const review = (number: number) =>
      unlinkedPrs.some((pr) => pr.repo === REPO && pr.number === number && pr.foundBy === 'review');
    const prCount = (number: number) =>
      tasks.find((task) => task.key === issueKey(number))?.prCount;
    return settledUnless([
      ...[1, 2, 3].flatMap((number) =>
        review(number) ? [] : [`${REPO}#${String(number)} not unlinked for review`],
      ),
      ...(unlinkedPrs.some((pr) => pr.repo === REPO && pr.number === 4) ? [`${REPO}#4 found`] : []),
      ...(prCount(1) === 0 ? [] : [`task ${issueKey(1)} has PR count ${String(prCount(1))}`]),
      ...(prCount(2) === 1 ? [] : [`task ${issueKey(2)} has PR count ${String(prCount(2))}`]),
    ]);
  },
};
