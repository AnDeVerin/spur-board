// Check runs and commit statuses on a commit, and which run of each check counts.
import type { PrFacts } from '@spur-board/contracts';
import { z } from 'zod';

// `event` is optional only so the committed live recordings, which never select it, still replay;
// the default branch read selects neither run number nor attempt.
const workflowRunWire = z.object({
  event: z.string().nullish(),
  runNumber: z.number().int().nullish(),
  runAttempt: z.number().int().nullish(),
  workflow: z.object({ id: z.string().min(1) }),
});
const checkRunWire = z
  .object({
    __typename: z.literal('CheckRun'),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    startedAt: z.string().nullish(),
    completedAt: z.string().nullable(),
    // `id`, `workflowRun` and `app` are optional only so the committed live recordings still
    // replay.
    checkSuite: z
      .object({
        createdAt: z.string(),
        id: z.string().nullish(),
        workflowRun: workflowRunWire.nullish(),
        app: z.object({ id: z.string().min(1) }).nullish(),
      })
      .nullish(),
    isRequired: z.boolean().nullish(),
  })
  .refine((run) => run.status !== 'COMPLETED' || run.conclusion !== null, {
    path: ['conclusion'],
  });
const statusContextWire = z.object({
  __typename: z.literal('StatusContext'),
  context: z.string(),
  state: z.string(),
  createdAt: z.string(),
  isRequired: z.boolean().nullish(),
});
export const contextWire = z.discriminatedUnion('__typename', [checkRunWire, statusContextWire]);
export type ContextWire = z.output<typeof contextWire>;

/** The contracts check state of a check run or commit status. */
export function checkState(node: ContextWire): PrFacts['checks'][number]['state'] {
  if (node.__typename === 'StatusContext') {
    const state = node.state.toLowerCase();
    return state === 'success'
      ? 'success'
      : state === 'pending'
        ? 'pending'
        : state === 'expected'
          ? 'expected'
          : 'failure';
  }
  if (node.status !== 'COMPLETED') return 'pending';
  const value = node.conclusion?.toLowerCase();
  const allowed: PrFacts['checks'][number]['state'][] = [
    'success',
    'neutral',
    'skipped',
    'failure',
    'cancelled',
    'timed_out',
    'action_required',
    'stale',
  ];
  return allowed.find((state) => state === value) ?? 'error';
}
/** When a context ran, to keep the latest of each check; an empty string sorts first. */
function contextAt(node: ContextWire): string {
  return node.__typename === 'StatusContext'
    ? node.createdAt
    : (node.startedAt ?? node.checkSuite?.createdAt ?? node.completedAt ?? '');
}
/** The display name of a check run or commit status. */
export function contextName(node: ContextWire): string {
  return node.__typename === 'StatusContext' ? node.context : node.name;
}
/**
 * Only reruns of one check replace each other: a commit status by its context, an Actions check
 * run by its workflow and job name, another check run by its app and name. A check run with
 * neither, as in the older recordings, falls back to its name.
 */
function checkKey(node: ContextWire): string {
  if (node.__typename === 'StatusContext') return `status:${node.context}`;
  const workflow = node.checkSuite?.workflowRun?.workflow.id;
  if (workflow !== undefined) return `check:${workflow}:${node.name}`;
  const app = node.checkSuite?.app?.id;
  return app === undefined ? `name:${node.name}` : `app:${app}:${node.name}`;
}
/**
 * The latest node of each check (see `checkKey`), sorted by display name, then key. Of two runs
 * with one time the later node wins.
 */
export function latestContexts<T extends ContextWire>(nodes: readonly T[]): T[] {
  const latest = new Map<string, T>();
  for (const node of nodes) {
    const key = checkKey(node);
    const old = latest.get(key);
    if (old !== undefined && contextAt(old) > contextAt(node)) continue;
    latest.set(key, node);
  }
  return [...latest.entries()]
    .sort(([a, x], [b, y]) => contextName(x).localeCompare(contextName(y)) || a.localeCompare(b))
    .map(([, node]) => node);
}

/**
 * The head commit's check suites, read in the PR detail query. Actions creates a suite for each
 * workflow run when the run starts, before its jobs create check runs. A denied suite arrives as
 * a null node; a denied list or commit, or a list without nodes, arrives as null.
 */
export const suiteListWire = z
  .object({
    checkSuites: z
      .object({
        nodes: z
          .array(
            z
              .object({
                id: z.string().nullish(),
                status: z.string(),
                createdAt: z.string(),
                workflowRun: workflowRunWire.nullable(),
              })
              .nullable(),
          )
          .nullable(),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
      })
      .nullable(),
  })
  .nullish();
export type SuiteListWire = z.output<typeof suiteListWire>;
/**
 * The head commit as read with a denied commit, suite list, suite or suite field: what is left of
 * the list is marked truncated, as it may miss the newest suite. Null without a readable list.
 */
export function partialSuites(commit: unknown): SuiteListWire {
  const list = suiteListWire.safeParse(commit).data?.checkSuites;
  return list ? { checkSuites: { ...list, pageInfo: { hasNextPage: true } } } : null;
}
type CheckRunWire = Extract<ContextWire, { __typename: 'CheckRun' }>;
type RunWire = z.output<typeof workflowRunWire>;
// A suite of one workflow. The two views can supply its event, but only the suite list has status.
interface Suite {
  at: number;
  id: string | null;
  event: string | null;
  number: number | null;
  attempt: number | null;
  status: string | undefined;
  /** The check runs of this suite among the contexts. */
  runs: CheckRunWire[];
}
/**
 * The suites of `workflow`, joined by node id from the suite list and the check runs. A suite
 * without an id gets one entry each time it is seen, and then ties. With `identify`, a listed
 * suite whose workflow run is null takes it from a check run of the same suite.
 */
function workflowSuites(
  workflow: string,
  nodes: readonly ContextWire[],
  commit: SuiteListWire,
  identify: boolean,
): Suite[] {
  const runs = nodes.filter((node) => node.__typename === 'CheckRun');
  const suites: Suite[] = [];
  const byId = new Map<string, Suite>();
  const add = (
    createdAt: string,
    id: string | null | undefined,
    wire: RunWire | null | undefined,
  ): Suite | undefined => {
    if (wire?.workflow.id !== workflow) return undefined;
    const event = wire.event ? wire.event : null;
    const known = id == null ? undefined : byId.get(id);
    if (known !== undefined) {
      known.event ??= event;
      known.number ??= wire.runNumber ?? null;
      known.attempt ??= wire.runAttempt ?? null;
      return known;
    }
    const suite: Suite = {
      at: Date.parse(createdAt),
      id: id ?? null,
      event,
      number: wire.runNumber ?? null,
      attempt: wire.runAttempt ?? null,
      status: undefined,
      runs: [],
    };
    suites.push(suite);
    if (suite.id !== null) byId.set(suite.id, suite);
    return suite;
  };
  const runOf = (id: string | null | undefined): RunWire | null | undefined =>
    id == null
      ? null
      : runs.find(({ checkSuite }) => checkSuite?.id === id && checkSuite.workflowRun)?.checkSuite
          ?.workflowRun;
  for (const listed of commit?.checkSuites?.nodes ?? []) {
    if (listed === null) continue;
    const wire = listed.workflowRun ?? (identify ? runOf(listed.id) : null);
    const suite = add(listed.createdAt, listed.id, wire);
    if (suite !== undefined) suite.status ??= listed.status;
  }
  for (const node of runs)
    if (node.checkSuite)
      add(node.checkSuite.createdAt, node.checkSuite.id, node.checkSuite.workflowRun)?.runs.push(
        node,
      );
  return suites;
}
/** The latest run of the check `key` in the suite. */
const jobIn = (suite: Suite, key: string): ContextWire | undefined =>
  latestContexts(suite.runs.filter((run) => checkKey(run) === key))[0];
/** Whether `a` is certainly a later run than `b`: by creation time, run number, then attempt. */
function isNewer(a: Suite, b: Suite): boolean {
  if (a.at !== b.at) return a.at > b.at;
  if (a.number === null || b.number === null) return false;
  if (a.number !== b.number) return a.number > b.number;
  return a.attempt !== null && b.attempt !== null && a.attempt > b.attempt;
}
/** How far a result is from a plain skip; of runs that cannot be ordered the highest counts. */
function severity(node: ContextWire): number {
  const state = checkState(node);
  if (state === 'skipped') return 0;
  if (state === 'success' || state === 'neutral') return 1;
  return state === 'pending' || state === 'expected' ? 2 : 3;
}
/**
 * The result of the check `key` in the newest of `suites` that has it. A suite loses to a newer
 * one only when their events certainly match: the same event, or the newer one has the checked
 * run's `event`. The worst result wins among the rest.
 */
function newestResult(
  suites: readonly Suite[],
  event: string | null,
  key: string,
): ContextWire | undefined {
  const withJob = suites.filter((suite) => jobIn(suite, key) !== undefined);
  const replaces = (a: Suite, b: Suite): boolean =>
    a.event !== null && (a.event === b.event || a.event === event) && isNewer(a, b);
  return withJob
    .filter((suite) => !withJob.some((other) => replaces(other, suite)))
    .flatMap((suite) => jobIn(suite, key) ?? [])
    .sort((a, b) => severity(b) - severity(a))[0];
}
/**
 * What replaces a skipped required check that would keep its state, since a skip passes the gate.
 * Of the suites not certainly older than `own`, the newest with the check decides
 * (`newestResult`). A green or no result is `pending` while any of these suites is unfinished,
 * unless the newest suite is known and `finished`: then an older run that never ends must not
 * hold the check.
 */
function newerThanSkip(
  own: Suite,
  candidates: readonly Suite[],
  event: string | null,
  key: string,
  finished: boolean,
): ContextWire | 'pending' | undefined {
  const newer = candidates.filter((suite) => suite !== own && !isNewer(own, suite));
  const worst = newestResult(newer, event, key);
  const result = worst === undefined ? 0 : severity(worst);
  if (result > 1) return worst;
  // Without a listed status, a check run still in progress shows the suite unfinished.
  const unfinished = newer.some(({ status, runs }) =>
    status === undefined ? runs.some((run) => run.status !== 'COMPLETED') : status !== 'COMPLETED',
  );
  if (unfinished && !finished) return 'pending';
  return result === 0 ? undefined : worst;
}
/**
 * A failed or timed-out check from `latestContexts`, required or not, and a skipped or cancelled
 * required one, follow the newest suite on the head for its workflow and trigger event. Join
 * suites and check runs by node ID and order suites by creation time, run number and attempt. The
 * matching job in that suite counts (see `checkKey`), so a failure in the newest suite itself
 * stays red while that suite runs. Without one, the check is `pending` while the suite is active
 * and keeps its prior state after the suite completes. A job context can supply a suite's missing
 * event.
 *
 * The prior state also stays when the newest suite cannot be told: a missing, denied or truncated
 * list, a null suite, an invalid time, an unresolved tie, or an unknown event on the check's own
 * run or on a suite that could be newest. Wherever the prior state stays, a skipped check first
 * gives way to what the response shows of newer runs (`newerThanSkip`). A check without a workflow
 * run always keeps its state.
 *
 * A required check that would end up skipped takes the failed or unfinished result of the same
 * check in a run of another event, if there is one. Each event's newest suite with the check
 * counts; creation times of different events are never compared, as one push starts them together.
 */
export function replacementSuiteDecision(
  node: ContextWire,
  nodes: readonly ContextWire[],
  commit: SuiteListWire,
): ContextWire | 'pending' | undefined {
  if (node.__typename !== 'CheckRun') return undefined;
  const states =
    node.isRequired === true
      ? ['skipped', 'cancelled', 'failure', 'timed_out']
      : ['failure', 'timed_out'];
  if (!states.includes(checkState(node))) return undefined;
  const run = node.checkSuite?.workflowRun;
  if (!run) return undefined;
  const identify = checkState(node) === 'skipped';
  const suites = workflowSuites(run.workflow.id, nodes, commit, identify);
  const decided = ownEventDecision(node, run, suites, commit);
  if (decided === 'pending' || node.isRequired !== true) return decided;
  if (checkState(decided ?? node) !== 'skipped') return decided;
  const event = suites.find((suite) => suite.runs.includes(node))?.event ?? null;
  const others = suites.filter((suite) => suite.event !== null && suite.event !== event);
  const other = newestResult(others, event, checkKey(node));
  return other !== undefined && severity(other) > 1 ? other : decided;
}
/** The part of `replacementSuiteDecision` that reads only the runs of the check's own event. */
function ownEventDecision(
  node: CheckRunWire,
  run: RunWire,
  suites: readonly Suite[],
  commit: SuiteListWire,
): ContextWire | 'pending' | undefined {
  const event = run.event ? run.event : null;
  const key = checkKey(node);
  const skipped = checkState(node) === 'skipped';
  // A suite without an event may be the newest run of this event.
  const candidates = suites.filter(
    (suite) => event === null || suite.event === null || suite.event === event,
  );
  const own = suites.find((suite) => suite.runs.includes(node));
  const prior = (finished = false): ContextWire | 'pending' | undefined =>
    skipped && own ? newerThanSkip(own, candidates, event, key, finished) : undefined;
  const list = commit?.checkSuites;
  // A suite that is denied or past the first page may be the newest one.
  if (
    event === null ||
    !list?.nodes ||
    list.pageInfo.hasNextPage ||
    list.nodes.some((suite) => suite === null) ||
    candidates.some((suite) => Number.isNaN(suite.at))
  )
    return prior();
  const order = (a: Suite, b: Suite): number =>
    (a.number ?? 0) - (b.number ?? 0) || (a.attempt ?? 0) - (b.attempt ?? 0);
  candidates.sort((a, b) => a.at - b.at || order(a, b));
  const newest = candidates.at(-1);
  if (newest?.event !== event) return prior();
  const tied = candidates.filter((suite) => suite.at === newest.at);
  if (tied.length > 1) {
    if (tied.some((suite) => suite.number === null)) return prior();
    const sameRun = tied.filter((suite) => suite.number === newest.number);
    const next = sameRun.at(-2);
    if (
      next !== undefined &&
      (next.attempt === newest.attempt || sameRun.some((suite) => suite.attempt === null))
    )
      return prior();
  }
  const decider = newest.id === null ? undefined : jobIn(newest, key);
  if (decider !== undefined) return decider;
  if (newest.status === undefined) return prior();
  return newest.status === 'COMPLETED' ? prior(true) : 'pending';
}
