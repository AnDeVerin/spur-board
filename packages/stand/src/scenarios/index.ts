// Scenarios as code: each one seeds a named board state through the public API, the fakes and,
// where no operation exists yet, a listed direct write. `index.ts` holds the types, the registry
// and the clients a seed gets.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OPERATIONS,
  successEnvelopeSchema,
  type Config,
  type integrationTokenRequestSchema,
  type OperationId,
  type tokenRequestSchema,
} from '@spur-board/contracts';
import type { InProcessDaemon } from '@spur-board/daemon/in-process';
import type { z } from 'zod';
import type { RouteResult } from '../control.ts';
import type { StandManifest } from '../manifest.ts';
import {
  approvalMulti,
  approvalRewritten,
  approvalStale,
  approvalStaleNoWatch,
  approvalStaleQuiet,
  approvalUncounted,
} from './approval-freshness.ts';
import { cardLong } from './card.ts';
import { commentRead } from './comment-read.ts';
import { curatorAcrossProjects } from './curator-across-projects.ts';
import { columnsBasic, columnsBasicJira, columnsUnknown } from './columns-basic.ts';
import { dispatchCourseCheck, dispatchCourseCheckTo } from './course-check.ts';
import { defaultBranchRed } from './default-branch.ts';
import {
  curatorAbsent,
  curatorEscalation,
  projectQuestionToOperator,
  operatorConversation,
  questionToCurator,
} from './curator.ts';
import {
  dispatchConflictInReadyToMerge,
  dispatchConflictInReview,
  dispatchCiRedAfterSubmit,
  dispatchCycleLimit,
  dispatchDeadExecutor,
  dispatchEditedComment,
  dispatchExternalComment,
  dispatchHappyPath,
  dispatchLongCommentHistory,
  dispatchReentrySameHead,
  dispatchReviewerStatusComment,
  dispatchReviewLoop,
  dispatchOrchestratorRole,
  dispatchSourceBlind,
} from './dispatcher.ts';
import {
  dispatchCloseAfterMerge,
  dispatchDoneNotice,
  dispatchDoneWrapUpNoPr,
  dispatchSplitPr,
  dispatchTicketDoneNoPr,
} from './split-pr.ts';
import { empty } from './empty.ts';
import { externalReviewQuiet } from './external-quiet.ts';
import { feedCodeHints } from './feed-code-hints.ts';
import { holdOutsideAnswer, holdPrComment, holdTicketComment, holdWrongMode } from './hold.ts';
import { callIntegration, type IntegrationAnswer } from './integration-call.ts';
import { integrationNetwork } from './integration-network.ts';
import { integrationScope } from './integration-scope.ts';
import { integrationTokenApproval } from './integration-token-approval.ts';
import { prFinality } from './pr-finality.ts';
import { qaCarried, qaSkipped } from './qa-basis.ts';
import { qaStubOrchestrator } from './qa-orchestrator.ts';
import {
  dispatchCancelledRequiredNewerRun,
  dispatchCiPendingAfterSubmit,
  dispatchCiRedNewHeadInProductReview,
  dispatchFailedOptionalNewerRun,
  dispatchFailedRequiredNewerRun,
  dispatchNewHeadInReadyToMerge,
  dispatchRequiredCheckSkipped,
  dispatchRingClosedTurn,
  dispatchSkippedRequiredNewerRun,
  dispatchSubmitBeforePrLinked,
  dispatchSubmitHeadMoved,
  dispatchSubmitNoPr,
} from './new-head.ts';
import { questionToOperator, questionToParkedWorker } from './question-to-operator.ts';
import { readmeBoard } from './readme-board.ts';
import { readyMirror, readyMirrorNotice } from './ready-mirror.ts';
import { remoteAgent } from './remote-agent.ts';
import { reviewDiscovery } from './review-discovery.ts';
import { reviewRequestEvents } from './review-request-events.ts';
import { reviewRequests, reviewRequestsShadow } from './review-requests.ts';
import { reviewRound } from './review-round.ts';
import { reviewTask } from './review-task.ts';
import { reviewsBaseMerge } from './reviews-base-merge.ts';
import { reviewsBoard, reviewsBoardBusy, reviewsBoardShadow } from './reviews-board.ts';
import {
  dispatchAnsweredThread,
  dispatchApprovalWithNotes,
  dispatchUnresolvedThread,
} from './review-threads.ts';
import { showcase } from './showcase.ts';
import { walkthrough } from './walkthrough.ts';
import { sourceBlind, sourceBlindJira } from './source-blind.ts';
import { spurLocalArtifactLinks } from './spur-local-artifact-links.ts';
import {
  spurTransitionsRapidRecovery,
  spurTransitionsCursorExpired,
  spurTransitionsKilledHolder,
  spurTurnStall,
} from './spur-transitions.ts';
import { sessionProvider } from './session-provider.ts';
import { twoSourceScenarios } from './two-session-sources.ts';
export { createScenarioFakes } from './fakes.ts';
import { spurSourceSilent } from './spur-source-silent.ts';
import { taskPrFacts } from './task-pr-facts.ts';
import { tokenApproval } from './token-approval.ts';
import { dispatchTurnView } from './turn-view.ts';
import { dispatchUnboundReview } from './unbound-review.ts';
import { workerKilledNoPr, workerKilledNoPrJira } from './worker-killed-no-pr.ts';

/** How often `until` and `wait` look again. */
const WAIT_STEP_MS = 100;
const DEFAULT_WAIT_MS = 30_000;

/** What a seed names, by group; the stand writes it into `stand.json` beside the name. */
export type ScenarioEntities = Omit<NonNullable<StandManifest['scenario']>, 'name'>;

export type Settled = { ok: true } | { ok: false; diagnostics: unknown };

type Role = 'operator' | 'worker' | 'orchestrator' | 'curator';
type Op<Id extends OperationId> = Extract<(typeof OPERATIONS)[number], { id: Id }>;
type Db = InProcessDaemon['store']['db'];

/** The board as a seed sees it: the public API by role, plus the stand's own poll and checks. */
export interface Board {
  /** The stand's role sessions; `worker`, `orchestrator` and `curator` call with these. */
  readonly roles: StandManifest['roles'];
  /** One operation through `POST /v1/ops/<id>`; a non-2xx answer throws. */
  call<Id extends OperationId>(
    role: Role,
    id: Id,
    input: z.input<Op<Id>['input']>,
    key?: string,
  ): Promise<z.output<Op<Id>['output']>>;
  /** Restarts the adapter runner, ticks and pulses the outbox; the outcome of each source. */
  poll(): Promise<Record<string, string>>;
  /**
   * Moves the stand clock forward by `ms`, ticks and pulses the outbox once like `stand clock`;
   * the adapter runner keeps its state. A shift outside 1..MAX_SHIFT_MS throws.
   */
  shiftClock(ms: number): Promise<void>;
  check(condition: string): Promise<Settled>;
  /** Re-checks `condition` until it holds; throws once `timeoutMs` passes. */
  wait(condition: string, timeoutMs?: number): Promise<void>;
  /** The anonymous token request `board token create` sends, for either kind of token. */
  requestToken(
    input: z.input<typeof tokenRequestSchema> | z.input<typeof integrationTokenRequestSchema>,
  ): Promise<void>;
  /**
   * `POST /v1/ops/<id>` on the integration listener with `bearer` and no other identity. `id` may
   * be any text: what the listener refuses is part of what a scenario checks.
   */
  integration(bearer: string, id: string, input: object): Promise<IntegrationAnswer>;
  /**
   * `POST /v1/ops/<id>` on the remote agents listener with `credential` as the bearer and no
   * other identity, as an agent on another machine sends it.
   */
  remote(credential: string, id: string, input: object, key?: string): Promise<IntegrationAnswer>;
  /** The agent API and the optional listeners, each undefined when it did not bind. */
  readonly listeners: {
    daemonUrl: string;
    integrationsUrl: string | undefined;
    remoteAgentsUrl: string | undefined;
  };
  /** A write no operation can make yet; `note` says why and lands in `scenario.direct`. */
  direct(note: string, write: (db: Db) => Promise<unknown>): Promise<void>;
  /** How often `text` occurs in the daemon log. */
  logCount(text: string): number;
  /** Re-runs `predicate` until it is true; throws `<label> not reached in <ms> ms` after `ms`. */
  until(label: string, ms: number, predicate: () => boolean | Promise<boolean>): Promise<void>;
}

export interface SlackMessage {
  n: number;
  text: string;
  actions: string[];
}

/** The stand's fakes as a seed sees them; a non-2xx answer throws. */
export interface ScenarioFakes {
  spur(verb: string, args?: Record<string, unknown>): Promise<unknown>;
  /** The fake session provider; the same verbs as `spur`. */
  provider(verb: string, args?: Record<string, unknown>): Promise<unknown>;
  github(verb: string, args?: Record<string, unknown>): Promise<unknown>;
  jira(verb: string, args?: Record<string, unknown>): Promise<unknown>;
  slack: {
    outbox(): Promise<{ messages: SlackMessage[]; violations: unknown[] }>;
    click(message: number, button: string, text?: string): Promise<unknown>;
    /** `/board <text>` from the operator in the feed channel, with the ephemeral replies. */
    command(text: string): Promise<{ ok: true; responses: unknown[] }>;
  };
}

interface SettledContext {
  board: Board;
  fakes: ScenarioFakes;
  entities: ScenarioEntities;
}

/** What a demo step sees: the board, the fakes, the seed's entities and the steps' own IDs. */
export interface DemoContext extends SettledContext {
  /** What earlier steps since the seed recorded, such as a turn or block ID; starts empty. */
  ids: Record<string, string>;
}

/** One step of `pnpm stand demo next`: a single visible change on the board. */
export interface DemoStep {
  title: string;
  /** One line the presenter says; `docs/contributing/demo-walkthrough.md` repeats it verbatim. */
  narration: string;
  /** The `?open=` value of the web view to show after the step, already URL-encoded. */
  open?(context: Pick<DemoContext, 'ids'>): string;
  /** Makes the change and returns once the board shows it; never calls an HTTP control route. */
  run(context: DemoContext): Promise<void>;
}

export interface Scenario {
  name: string;
  summary: string;
  /**
   * Merged into the stand's config: `thresholds`, `adapters` and `slack` deep-merge, `stand`
   * replaces the `columns`, `dispatcher`, `spurProjects`, `approvalWatch` and `flows` of the
   * `stand` project, `standJira` the `dispatcher` and `spurProjects` of the `stand-jira` project,
   * and
   * `spurProjects` the top-level board-wide list, `integrations` deep-merges over the stand's
   * free integration port, and `remoteAgents` turns the remote agents listener on. Nothing else
   * may change.
   */
  config?: {
    thresholds?: Partial<Config['thresholds']>;
    /** `curator-across-projects` makes `stand-curator` the board-wide operator. */
    spurProjects?: Config['spurProjects'];
    /**
     * `curator-across-projects` gives the stand-jira project a curator of its own and turns its
     * dispatcher on, so STAND-1 waits in Dev.
     */
    standJira?: {
      dispatcher?: { mode: 'shadow' | 'on' };
      spurProjects?: Config['projects'][number]['spurProjects'];
    };
    adapters?: Record<string, object>;
    /** The operator conversation scenario names its default addressee. */
    slack?: { defaultAddressee?: string };
    /** `integration-network` binds another loopback address and lowers a token limit. */
    integrations?: {
      bind?: string;
      limits?: Partial<Config['integrations']['limits']>;
    };
    /** `remote-agent` turns the remote agents listener on, on a free port. */
    remoteAgents?: { port?: number };
    stand?: {
      columns?: object[];
      dispatcher?: { mode: 'shadow' | 'on' };
      /** The full list; the curator scenarios add `stand-curator` as the project's curator. */
      spurProjects?: Config['projects'][number]['spurProjects'];
      /** The approval freshness scenarios watch `back/` and `front/`. */
      approvalWatch?: Config['projects'][number]['approvalWatch'];
      /**
       * The review request scenarios give the project the reviews flow, so the web shows tabs;
       * `review-round` and the `reviews-board` scenarios bind its agent-review orchestrator.
       */
      flows?: {
        reviews?: {
          mode?: 'shadow' | 'on';
          reviewerLogin?: string;
          teams?: string[];
          orchestrator?: string;
        };
      };
    };
  };
  seed(board: Board, fakes: ScenarioFakes, clock: { now(): number }): Promise<ScenarioEntities>;
  /** Whether the state the seed set up has arrived; `stand wait scenario` re-runs it. */
  settled(context: SettledContext): Promise<Settled>;
  /** The steps `pnpm stand demo next` runs in order after the seed. */
  demo?: readonly DemoStep[];
}

export const SCENARIOS: readonly Scenario[] = [
  empty,
  columnsBasic,
  columnsUnknown,
  questionToOperator,
  questionToParkedWorker,
  questionToCurator,
  curatorEscalation,
  curatorAbsent,
  projectQuestionToOperator,
  operatorConversation,
  curatorAcrossProjects,
  workerKilledNoPr,
  spurSourceSilent,
  spurLocalArtifactLinks,
  sourceBlind,
  tokenApproval,
  integrationScope,
  integrationNetwork,
  integrationTokenApproval,
  feedCodeHints,
  columnsBasicJira,
  workerKilledNoPrJira,
  sourceBlindJira,
  defaultBranchRed,
  dispatchHappyPath,
  dispatchSplitPr,
  dispatchTicketDoneNoPr,
  dispatchDoneWrapUpNoPr,
  dispatchCloseAfterMerge,
  dispatchDoneNotice,
  prFinality,
  reviewRequests,
  reviewRequestsShadow,
  reviewRequestEvents,
  reviewDiscovery,
  reviewRound,
  reviewsBoard,
  reviewsBoardBusy,
  reviewsBoardShadow,
  reviewTask,
  reviewsBaseMerge,
  dispatchReviewLoop,
  dispatchOrchestratorRole,
  dispatchCiRedAfterSubmit,
  dispatchConflictInReview,
  dispatchConflictInReadyToMerge,
  dispatchReentrySameHead,
  dispatchEditedComment,
  dispatchExternalComment,
  dispatchDeadExecutor,
  dispatchSourceBlind,
  dispatchCycleLimit,
  dispatchCourseCheck,
  dispatchCourseCheckTo,
  dispatchLongCommentHistory,
  dispatchCiPendingAfterSubmit,
  dispatchSkippedRequiredNewerRun,
  dispatchCancelledRequiredNewerRun,
  dispatchFailedRequiredNewerRun,
  dispatchFailedOptionalNewerRun,
  dispatchRequiredCheckSkipped,
  dispatchSubmitBeforePrLinked,
  dispatchSubmitHeadMoved,
  dispatchSubmitNoPr,
  dispatchNewHeadInReadyToMerge,
  dispatchCiRedNewHeadInProductReview,
  dispatchRingClosedTurn,
  dispatchTurnView,
  dispatchReviewerStatusComment,
  dispatchUnresolvedThread,
  dispatchApprovalWithNotes,
  dispatchAnsweredThread,
  taskPrFacts,
  dispatchUnboundReview,
  externalReviewQuiet,
  qaCarried,
  qaSkipped,
  qaStubOrchestrator,
  approvalStale,
  approvalStaleQuiet,
  approvalMulti,
  approvalRewritten,
  approvalUncounted,
  approvalStaleNoWatch,
  spurTransitionsRapidRecovery,
  spurTransitionsCursorExpired,
  spurTransitionsKilledHolder,
  spurTurnStall,
  sessionProvider,
  ...twoSourceScenarios,
  remoteAgent,
  holdOutsideAnswer,
  holdWrongMode,
  holdTicketComment,
  holdPrComment,
  cardLong,
  commentRead,
  readmeBoard,
  readyMirror,
  readyMirrorNotice,
  showcase,
  walkthrough,
];

export const scenarioNames = (scenarios: readonly Scenario[] = SCENARIOS): string[] =>
  scenarios.map(({ name }) => name);

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base: unknown, extra: unknown): unknown {
  if (!isPlain(base) || !isPlain(extra)) return extra;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) result[key] = merge(base[key], value);
  return result;
}

/**
 * The stand's config with the scenario's `thresholds`, `adapters`, `slack` and `integrations`
 * deep-merged in, its `stand` and `standJira` keys written over those projects' own, its
 * `spurProjects` as the top-level list and its `remoteAgents` as the section.
 */
export function mergeConfig(
  config: Record<string, unknown>,
  extra: NonNullable<Scenario['config']>,
): Record<string, unknown> {
  const { stand, standJira } = extra;
  const over: Record<string, object | undefined> = { stand, 'stand-jira': standJira };
  return {
    ...config,
    ...(stand === undefined && standJira === undefined
      ? {}
      : {
          projects: (config['projects'] as Record<string, unknown>[]).map((project) => ({
            ...project,
            ...over[project['id'] as string],
          })),
        }),
    ...(extra.spurProjects === undefined ? {} : { spurProjects: extra.spurProjects }),
    ...(extra.thresholds === undefined
      ? {}
      : { thresholds: merge(config['thresholds'], extra.thresholds) }),
    ...(extra.adapters === undefined
      ? {}
      : { adapters: merge(config['adapters'], extra.adapters) }),
    ...(extra.slack === undefined ? {} : { slack: merge(config['slack'], extra.slack) }),
    ...(extra.integrations === undefined
      ? {}
      : { integrations: merge(config['integrations'], extra.integrations) }),
    ...(extra.remoteAgents === undefined ? {} : { remoteAgents: extra.remoteAgents }),
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('The stand is stopping.'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function answer(response: Response, what: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${what} answered ${String(response.status)}: ${text}`);
  return successEnvelopeSchema.parse(JSON.parse(text)).value;
}

/**
 * The board client of one running daemon. `signal` aborts every wait when the stand stops, so a
 * seed cannot hold shutdown. `notes` collects what `direct` wrote.
 */
export function createBoardClient(options: {
  daemonUrl: string;
  /** The integration listener; undefined when it did not bind. */
  integrationsUrl: string | undefined;
  /** The remote agents listener; undefined when it is off or did not bind. */
  remoteAgentsUrl: string | undefined;
  operatorToken: string;
  roles: StandManifest['roles'];
  home: string;
  db: Db;
  poll: () => Promise<RouteResult>;
  clock: (shiftMs: number) => Promise<RouteResult>;
  check: (condition: string) => Promise<Settled>;
  signal: AbortSignal;
}): { board: Board; notes: string[] } {
  const { signal } = options;
  const notes: string[] = [];
  const stopped = (): void => {
    if (signal.aborted) throw new Error('The stand is stopping.');
  };
  const board: Board = {
    roles: options.roles,
    async call(role, id, input, key) {
      stopped();
      const op = OPERATIONS.find((candidate) => candidate.id === id);
      if (op === undefined) throw new Error(`Unknown operation ${id}.`);
      const response = await fetch(`${options.daemonUrl}/v1/ops/${id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(role === 'operator'
            ? { authorization: `Bearer ${options.operatorToken}` }
            : { 'x-board-session': options.roles[role] }),
        },
        body: JSON.stringify({ input, ...(key === undefined ? {} : { key }) }),
        signal,
      });
      return op.output.parse(await answer(response, id)) as never;
    },
    async poll() {
      stopped();
      const result = await options.poll();
      if (result.status !== 200)
        throw new Error(`poll answered ${String(result.status)}: ${JSON.stringify(result.body)}`);
      const { outcomes } = result.body as { outcomes: { source: string; outcome: string }[] };
      return Object.fromEntries(outcomes.map(({ source, outcome }) => [source, outcome]));
    },
    async shiftClock(ms) {
      stopped();
      const result = await options.clock(ms);
      if (result.status !== 200)
        throw new Error(`clock answered ${String(result.status)}: ${JSON.stringify(result.body)}`);
    },
    check: options.check,
    async wait(condition, timeoutMs = DEFAULT_WAIT_MS) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        stopped();
        const result = await options.check(condition);
        if (result.ok) return;
        if (Date.now() >= deadline)
          throw new Error(
            `${condition} not reached in ${String(timeoutMs)} ms: ${JSON.stringify(result.diagnostics)}`,
          );
        await sleep(WAIT_STEP_MS, signal);
      }
    },
    async requestToken(input) {
      stopped();
      const response = await fetch(`${options.daemonUrl}/v1/tokens/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal,
      });
      await answer(response, 'token request');
    },
    async integration(bearer, id, input) {
      stopped();
      return callIntegration(options.integrationsUrl, bearer, id, input, signal);
    },
    async remote(credential, id, input, key) {
      stopped();
      if (options.remoteAgentsUrl === undefined)
        throw new Error('The remote agents listener is not bound.');
      const response = await fetch(`${options.remoteAgentsUrl}/v1/ops/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        body: JSON.stringify({ input, ...(key === undefined ? {} : { key }) }),
        signal,
      });
      return {
        status: response.status,
        body: (await response.json()) as IntegrationAnswer['body'],
      };
    },
    listeners: {
      daemonUrl: options.daemonUrl,
      integrationsUrl: options.integrationsUrl,
      remoteAgentsUrl: options.remoteAgentsUrl,
    },
    async direct(note, write) {
      stopped();
      await write(options.db);
      notes.push(note);
    },
    logCount(text) {
      const log = readFileSync(join(options.home, 'logs', 'daemon.log'), 'utf8');
      return log.split(text).length - 1;
    },
    async until(label, ms, predicate) {
      const deadline = Date.now() + ms;
      for (;;) {
        stopped();
        if (await predicate()) return;
        if (Date.now() >= deadline) throw new Error(`${label} not reached in ${String(ms)} ms`);
        await sleep(WAIT_STEP_MS, signal);
      }
    },
  };
  return { board, notes };
}
