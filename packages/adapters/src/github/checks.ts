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
// A suite of one workflow. The two views can supply its event, but only the suite list has status.
interface Suite {
  at: number;
  id: string | null;
  event: string | null;
  number: number | null;
  attempt: number | null;
  status: string | undefined;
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
 * When the newest suite cannot be told (a truncated list, a null suite, an invalid time, an
 * unresolved tie, or an unknown event on the check's own run or on a suite that could be newest),
 * the check keeps its prior state. A skipped one passes the gate, so it is `pending` instead while
 * the list shows another unfinished suite that could be a newer run. A check without a workflow
 * run, and a missing or denied list, always keep the prior state.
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
  const own = node.checkSuite;
  const run = own?.workflowRun;
  const list = commit?.checkSuites;
  if (!own || !run || !list?.nodes) return undefined;
  const event = run.event ? run.event : null;
  type RunWire = z.output<typeof workflowRunWire>;
  const ofWorkflow = (wire: RunWire | null | undefined): wire is RunWire =>
    wire?.workflow.id === run.workflow.id;
  // One entry per node id; a suite without an id may be listed twice and then ties.
  const suites: Suite[] = [];
  const byId = new Map<string, Suite>();
  const add = (
    createdAt: string,
    id: string | null | undefined,
    wire: RunWire,
    status?: string,
  ) => {
    const suiteEvent = wire.event ? wire.event : null;
    const known = id == null ? undefined : byId.get(id);
    if (known !== undefined) {
      known.event ??= suiteEvent;
      known.status ??= status;
      known.number ??= wire.runNumber ?? null;
      known.attempt ??= wire.runAttempt ?? null;
      return;
    }
    const suite: Suite = {
      at: Date.parse(createdAt),
      id: id ?? null,
      event: suiteEvent,
      number: wire.runNumber ?? null,
      attempt: wire.runAttempt ?? null,
      status,
    };
    suites.push(suite);
    if (suite.id !== null) byId.set(suite.id, suite);
  };
  for (const suite of list.nodes)
    if (suite !== null && ofWorkflow(suite.workflowRun))
      add(suite.createdAt, suite.id, suite.workflowRun, suite.status);
  for (const other of nodes)
    if (
      other.__typename === 'CheckRun' &&
      other.checkSuite &&
      ofWorkflow(other.checkSuite.workflowRun)
    )
      add(other.checkSuite.createdAt, other.checkSuite.id, other.checkSuite.workflowRun);
  // A suite without an event may be the newest run of this event.
  const candidates = suites.filter(
    (suite) => event === null || suite.event === null || suite.event === event,
  );
  const ownAt = Date.parse(own.createdAt);
  // The answer when the newest suite is unknown. Only listed suites have a status. Two suites
  // without an id are never taken for one, and an invalid time never rules a suite out.
  const unknownNewest = (): 'pending' | undefined =>
    checkState(node) === 'skipped' &&
    candidates.some(
      (suite) =>
        suite.status !== undefined &&
        suite.status !== 'COMPLETED' &&
        !(suite.at < ownAt) &&
        (suite.id === null || suite.id !== own.id),
    )
      ? 'pending'
      : undefined;
  // A suite that is denied or past the first page may be the newest one.
  if (
    event === null ||
    list.pageInfo.hasNextPage ||
    list.nodes.some((suite) => suite === null) ||
    candidates.some((suite) => Number.isNaN(suite.at))
  )
    return unknownNewest();
  const order = (a: Suite, b: Suite): number =>
    (a.number ?? 0) - (b.number ?? 0) || (a.attempt ?? 0) - (b.attempt ?? 0);
  candidates.sort((a, b) => a.at - b.at || order(a, b));
  const newest = candidates.at(-1);
  if (newest?.event !== event) return unknownNewest();
  const tied = candidates.filter((suite) => suite.at === newest.at);
  if (tied.length > 1) {
    if (tied.some((suite) => suite.number === null)) return unknownNewest();
    const sameRun = tied.filter((suite) => suite.number === newest.number);
    const next = sameRun.at(-2);
    if (
      next !== undefined &&
      (next.attempt === newest.attempt || sameRun.some((suite) => suite.attempt === null))
    )
      return unknownNewest();
  }
  const key = checkKey(node);
  const [decider] = latestContexts(
    nodes.filter(
      (other) =>
        other.__typename === 'CheckRun' &&
        newest.id !== null &&
        other.checkSuite?.id === newest.id &&
        checkKey(other) === key,
    ),
  );
  if (decider !== undefined) return decider;
  if (newest.status === undefined || newest.status === 'COMPLETED') return undefined;
  return 'pending';
}
