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
 * five PRs last changed, so only the re-list that a new reviewer selection starts finds them. The
 * PRs are #3-#7, after issues #1-#2, as GitHub numbers issues and PRs in one space. Colleague PRs
 * #3-#5 ask stand-reviewer for a review (#3 by name, #4 through team Stand-Team, #5 by its own
 * review) and each becomes a reviews task in agent-review, linked to its PR; #6 asks someone else.
 * #3's branch names task #1, but no link pattern runs on another author's PR, so it has no keys
 * and links only to its reviews task; the operator's #7 links to task #2.
 */
export const reviewDiscovery: Scenario = {
  name: 'review-discovery',
  summary: `The reviews flow on project stand with reviewer ${REVIEWER} and team stand-team, enabled after a poll: colleague PRs ${REPO}#3-#5 are found for review and become reviews tasks in agent-review, #6 asks another reviewer and is not found, and the operator's #7 links to task ${issueKey(2)}.`,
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
      await fakes.github('create', { repo: REPO, number: i + 3, seed: { ...seed, updatedAt } });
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
        requested: `${REPO}#3`,
        team: `${REPO}#4`,
        reviewed: `${REPO}#5`,
        other: `${REPO}#6`,
        own: `${REPO}#7`,
      },
    };
  },
  async settled({ board }) {
    const polled = await board.check('sources-polled');
    if (!polled.ok) return polled;
    const { tasks, unlinkedPrs } = await board.call('operator', 'status.get', { detail: true });
    const reviews = (number: number) => {
      const key = `${REPO}#${String(number)}`;
      const task = tasks.find((row) => row.key === key);
      return task?.column === 'agent-review' && task.prCount === 1
        ? []
        : [`${key} is no reviews task in agent-review with its PR`];
    };
    const prCount = (number: number) =>
      tasks.find((task) => task.key === issueKey(number))?.prCount;
    return settledUnless([
      ...[3, 4, 5].flatMap(reviews),
      ...(unlinkedPrs.some((pr) => pr.repo === REPO && pr.number === 6) ? [`${REPO}#6 found`] : []),
      ...(prCount(1) === 0 ? [] : [`task ${issueKey(1)} has PR count ${String(prCount(1))}`]),
      ...(prCount(2) === 1 ? [] : [`task ${issueKey(2)} has PR count ${String(prCount(2))}`]),
    ]);
  },
};
