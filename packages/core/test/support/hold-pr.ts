// A board for `block.hold --watch pr-comment` tests: a ticket task, its pull request read by a
// poll, and a registry whose pull request poller answers what the test sets.
import {
  commentGateSchema,
  configSchema,
  ok,
  type ActorId,
  type Config,
  type PollPrResult,
  type PrFacts,
  type PrFeedback,
  type PrPoller,
  type TicketFacts,
} from '@spur-board/contracts';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  type Store,
} from '../../src/index.ts';
import { openTempStore } from './store.ts';

export const AT = '2026-12-01T10:00:00.000Z';
export const LATER = '2026-12-01T10:05:00.000Z';
export const EARLIER = '2026-12-01T09:00:00.000Z';
const TICKETS = 'github-issues:board:o/r';
export const PRS = 'github:board:org/repo';
export const KEY = 'o/r#9';
export const PR_URL = 'https://github.com/Org/Repo/pull/5';
const holdConfig = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['org/repo'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'worker', role: 'worker' }],
    },
  ],
  digest: { tz: 'UTC' },
});

/** A comment or review on the pull request; `login` null for a deleted account. */
export function entry(
  id: string,
  at: string,
  over: Partial<PrFeedback> & { login?: string | null; bot?: boolean } = {},
): PrFeedback {
  const { login = 'reviewer', bot = false, ...rest } = over;
  return {
    kind: 'comment',
    id,
    author: login === null ? null : { login, type: bot ? 'bot' : 'user' },
    postedAt: at,
    url: `${PR_URL}#issuecomment-${id}`,
    ...rest,
  };
}
// The newest entry is the agent's own question: the baseline takes any author.
export const QUESTION = entry('100', AT, { login: 'operator' });
export const FEEDBACK = [entry('90', EARLIER), QUESTION];

export function prFact(over: Partial<PrFacts> = {}): PrFacts {
  return {
    repo: 'Org/Repo',
    number: 5,
    url: PR_URL,
    title: 'o/r#9 work',
    author: 'operator',
    headSha: 'a'.repeat(40),
    headBranch: 'o/r#9-work',
    state: 'open',
    draft: true,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [KEY],
    updatedAt: AT,
    feedback: FEEDBACK,
    ...over,
  };
}

function ticket(): TicketFacts {
  return {
    trackerId: TICKETS,
    id: 'node-9',
    key: KEY,
    title: 'A ticket',
    status: 'open',
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter: true,
    url: 'https://github.com/o/r/issues/9',
    updatedAt: AT,
  };
}

export const read = (facts: PrFacts = prFact()): PollPrResult =>
  ok({ status: 'ok', facts, observedAt: AT });

const stores: Store[] = [];
/** Closes the stores `setup` opened; each test file calls it in `afterEach`. */
export async function closeStores(): Promise<void> {
  for (const store of stores.splice(0)) await store.close();
}

/**
 * A board with task `o/r#9` and, unless `linked` is false, its draft pull request Org/Repo#5 read
 * by a poll (with `pr` applied to every read); the registry's pull request poller answers
 * `answer` (no poller when null).
 */
export async function setup(
  options: {
    answer?: PollPrResult | null;
    linked?: boolean;
    config?: Config;
    pr?: Partial<PrFacts>;
  } = {},
) {
  const config = options.config ?? holdConfig;
  const { store } = openTempStore('core-hold-pr-watch-');
  stores.push(store);
  const clock = { now: () => Date.parse(AT) };
  const core = createObservationCore({ store, config, clock });
  const apply = createApply({ store, config, clock });
  const calls: Parameters<PrPoller['pollPr']>[] = [];
  let answer = options.answer === undefined ? read(prFact(options.pr)) : options.answer;
  let during: (() => Promise<void>) | undefined;
  const poller: PrPoller['pollPr'] = async (...args) => {
    calls.push(args);
    await during?.();
    return answer ?? read();
  };
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: new Map(),
    ...(options.answer === null ? {} : { prPoller: () => poller }),
  });
  const observe = (
    source: string,
    item:
      | { kind: 'pr'; facts: PrFacts }
      | {
          kind: 'ticket';
          facts: TicketFacts;
          comments?: { gate: ReturnType<typeof commentGateSchema.parse>; newest: null };
        },
  ) =>
    core.observe(source, {
      batch: { source, observedAt: LATER, complete: true, items: [item], entities: [] },
      effectiveComplete: true,
      state: { lastCompleteAt: LATER, gone: [] },
      outcomes: [],
    });
  await observe(TICKETS, { kind: 'ticket', facts: ticket() });
  if (options.linked !== false) await observe(PRS, { kind: 'pr', facts: prFact(options.pr) });
  let keys = 0;
  return {
    store,
    calls,
    answer(next: PollPrResult) {
      answer = next;
    },
    during(hook: () => Promise<void>) {
      during = hook;
    },
    /** A later poll of the pull request with `over` applied. */
    poll: (over: Partial<PrFacts> = {}) =>
      observe(PRS, { kind: 'pr', facts: prFact({ updatedAt: LATER, ...options.pr, ...over }) }),
    /** A poll of the ticket with its comments read. */
    pollTicket: () =>
      observe(TICKETS, {
        kind: 'ticket',
        facts: { ...ticket(), updatedAt: LATER },
        comments: { gate: commentGateSchema.parse('g2'), newest: null },
      }),
    /** `actor` holds `task` with `--watch pr-comment`, or plain. */
    hold: (task = KEY, plain = false, actor: ActorId = 'operator') =>
      apply(
        registry['block.hold'],
        {
          task,
          reason: "waiting for the reviewer's answer on the plan",
          ...(plain ? {} : { watch: 'pr-comment' as const }),
        },
        actor,
        `hold-${String(++keys)}`,
      ),
    watches: () => store.db.selectFrom('block_pr_watch').selectAll().execute(),
    blocks: () => store.db.selectFrom('block').selectAll().orderBy('id').execute(),
  };
}

export type Board = Awaited<ReturnType<typeof setup>>;
/** The newest hold block. */
export const lastBlock = async (b: Board) =>
  (await b.blocks()).filter((row) => row.type === 'hold').at(-1);
