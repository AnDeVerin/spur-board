// Every mark of a task comment: read, new for one worker or two, new for the operator and for the
// agent-review orchestrator, and a worker's own comment that nobody else reads.
import { randomUUID } from 'node:crypto';
import { begin, entities, flow, ISSUE, REPO } from './dispatcher.ts';
import { issueKey, settledUnless, STAND_SPUR_PROJECTS } from './helpers.ts';
import type { Board, Scenario } from './index.ts';

const SHARED = issueKey(2);
const REVIEW = `${REPO}#3`;
const REVIEWER = 'stand-reviewer';
/** One long name, so the line that names both workers wraps on a narrow screen. */
const SECOND_WORKER = 'second-worker-with-a-session-name-that-is-long-enough-to-wrap-on-a-phone';
const WORKER_PROJECT = 'Stand workers';

/** Several paragraphs, with a path that has no space to wrap at. */
const longText = (subject: string): string =>
  [
    `${subject} Please read all of it before the next push.`,
    'The poll stops after a secondary rate limit and keeps its cursor, but the status bar still shows the time of the last good read. A person who opens the board in that minute sees old checks and no reason for them.',
    'Start from packages/adapters/src/github/a-directory-name-without-spaces/another-directory-name-without-spaces/rate-limit-window.ts and follow the retry time from the response to the source state.',
    'Then check three cases: the limit ends before the next poll, the limit outlasts two polls, and the daemon restarts while it waits. Each one needs a test that fails without the fix.',
  ].join('\n\n');

const add = async (
  board: Board,
  role: 'operator' | 'worker' | 'orchestrator',
  task: string,
  text: string,
): Promise<string> =>
  (await board.call(role, 'comment.add', { task, text }, randomUUID())).comment.id;

export const commentRead: Scenario = {
  name: 'comment-read',
  summary: `Task comments, new and read: on ${ISSUE} the worker has one read, one new and one edited after it was read, and its own has no mark; on ${SHARED} two workers read the same two, one long; on the colleague's review request ${REVIEW} two of stand-qa wait for the operator and one of the operator waits for stand-qa.`,
  config: {
    stand: {
      ...flow().stand,
      spurProjects: STAND_SPUR_PROJECTS.map((entry) =>
        entry.role === 'worker' ? { ...entry, displayName: WORKER_PROJECT } : entry,
      ),
      flows: { reviews: { mode: 'on', reviewerLogin: REVIEWER, orchestrator: 'stand-qa' } },
    },
  },
  async seed(board, fakes) {
    await begin(board, fakes, 'Show who still has to read a comment');
    await fakes.github('issue-open', { repo: REPO, number: 2, title: 'Two workers on one task' });
    await fakes.github('create', {
      repo: REPO,
      number: 3,
      seed: { author: { login: 'stand-colleague' } },
    });
    await board.poll();
    await board.call('operator', 'link.add', {
      mode: 'session',
      task: SHARED,
      session: board.roles.worker,
      reason: 'Stand comment readers',
    });
    // `link.add` gives a second session the role `other`; the label of a Spur link keeps `worker`.
    await fakes.spur('session', {
      id: SECOND_WORKER,
      project: 'stand-worker',
      links: [{ label: 'board-worker', url: `https://github.com/${REPO}/issues/2` }],
    });
    await board.poll();

    const read = await add(board, 'operator', ISSUE, 'Use the wording of the status bar.');
    const edited = await add(board, 'operator', ISSUE, 'Keep the old label.');
    await board.call(
      'worker',
      'inbox.ack',
      {
        entries: [
          { id: read, revision: 1 },
          { id: edited, revision: 1 },
        ],
      },
      randomUUID(),
    );
    await board.call(
      'operator',
      'comment.edit',
      { comment: edited, text: 'Use the new label after all.' },
      randomUUID(),
    );
    const own = await add(board, 'worker', ISSUE, 'The label is in place.');
    const unread = await add(board, 'operator', ISSUE, 'Check the narrow screen too.');

    const long = await add(board, 'operator', SHARED, longText('Split this work between you.'));
    const shared = await add(board, 'operator', SHARED, 'Say here who takes the tests.');

    const toOrchestrator = await add(board, 'operator', REVIEW, 'Look at the retry first.');
    const reviewLong = await add(
      board,
      'orchestrator',
      REVIEW,
      longText('This is what the review found.'),
    );
    const review = await add(board, 'orchestrator', REVIEW, 'Is the wait shown on purpose?');
    return entities(board, {
      tasks: { flow: ISSUE, shared: SHARED },
      prs: { review: REVIEW },
      comments: {
        read,
        edited,
        own,
        unread,
        long,
        shared,
        toOrchestrator,
        reviewLong,
        review,
      },
      sessions: {
        worker: board.roles.worker,
        secondWorker: SECOND_WORKER,
        orchestrator: board.roles.orchestrator,
      },
    });
  },
  async settled({ board, entities: named }) {
    const worker = `agent:stand-worker/${board.roles.worker}`;
    const both = [worker, `agent:stand-worker/${SECOND_WORKER}`];
    const expected: Record<string, readonly string[] | undefined> = {
      read: [],
      edited: [worker],
      own: undefined,
      unread: [worker],
      long: both,
      shared: both,
      toOrchestrator: ['orchestrator:agent-review'],
      reviewLong: ['operator'],
      review: ['operator'],
    };
    const tasks = await Promise.all(
      [ISSUE, SHARED, REVIEW].map((task) => board.call('operator', 'task.get', { task })),
    );
    const comments = tasks.flatMap((task) => task.comments);
    return settledUnless(
      Object.entries(expected).flatMap(([name, readers]) => {
        const comment = comments.find(({ id }) => id === named.comments?.[name]);
        if (comment === undefined) return [`no comment ${name}`];
        const unreadBy = comment.unreadBy;
        return JSON.stringify(unreadBy) === JSON.stringify(readers)
          ? []
          : [`${name} is unread by ${JSON.stringify(unreadBy)}, not ${JSON.stringify(readers)}`];
      }),
    );
  },
};
