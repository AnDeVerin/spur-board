// `task.get --include-pr-facts` gives the flow task the stored facts and summary of PR #1, the same
// as the detailed status row: green checks, an approval on the head and one unresolved thread.
import { awaitTurn, entities, flow, ISSUE, REPO, toReadyToMerge } from './dispatcher.ts';
import { settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';

const prKey = (pr: { repo: string; number: number }) =>
  `${pr.repo.toLowerCase()}#${String(pr.number)}`;

export const taskPrFacts: Scenario = {
  name: 'task-pr-facts',
  summary: `An approval with one inline note sends ${ISSUE} back to Dev; task.get includePrFacts shows PR #1 as the detailed status row does.`,
  config: flow(),
  async seed(board, fakes) {
    await toReadyToMerge(board, fakes);
    await fakes.github('review', { repo: REPO, number: 1, state: 'APPROVED', threads: 1 });
    await board.poll();
    await awaitTurn(board, 'worker', 'dev: unresolved_threads, no_submit_on_head');
    return entities(board);
  },
  async settled({ board }) {
    const problems: string[] = [];
    const { prFacts = [] } = await board.call('operator', 'task.get', {
      task: ISSUE,
      includePrFacts: true,
    });
    const row = (
      await board.call('operator', 'status.get', { project: 'stand', detail: true })
    ).tasks.find(({ key }) => key === ISSUE);
    const [entry] = prFacts;
    if (prFacts.length !== 1 || entry === undefined)
      return settledUnless([`task.get lists ${String(prFacts.length)} PR entries, not 1`]);
    const facts = row?.prs?.find((pr) => prKey(pr) === prKey(entry));
    const summary = row?.prSummary?.find((pr) => prKey(pr) === prKey(entry));
    if (JSON.stringify(entry.facts) !== JSON.stringify(facts))
      problems.push('task.get facts differ from the detailed status row');
    if (JSON.stringify(entry.summary) !== JSON.stringify(summary))
      problems.push('task.get summary differs from the detailed status row');
    const got = entry.summary;
    if (
      got === null ||
      got.checks.pass < 1 ||
      got.reviewsOnHead.approved.length === 0 ||
      got.threads.unresolved !== 1
    )
      problems.push(`the summary is ${JSON.stringify(got)}`);
    return settledUnless(problems);
  },
};
