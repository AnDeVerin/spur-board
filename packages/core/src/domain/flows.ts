import {
  COLUMNS,
  FLOW_COLUMN_IDS,
  isTodoGroupColumn,
  type AnyColumnId,
  type ColumnId,
  type Config,
  type DispatcherMode,
  type FlowId,
  type GateCondition,
  type ReviewsCondition,
} from '@spur-board/contracts';
import { operatorWhenUnbound } from './dispatch.ts';
import { COLUMN_CONDITIONS, threadsFrom, type GateProject, type TaskGateFacts } from './gates.ts';
import { REVIEWS_COLUMN_CONDITIONS } from './reviews-rules.ts';

// The flows a task can belong to, each as a descriptor: its columns in order, each column's exit
// conditions and default executor, and the reader of its facts. The dev gates still run as code in
// `gates.ts` and `dispatch.ts`; the dev descriptor is derived from their tables, not copied.

/**
 * One exit condition of a column. `params` resolves what the condition reads from the project;
 * `enforcedFrom` is the leftmost column from which the condition holds the gate, when the project
 * moves it.
 */
export interface FlowCondition {
  name: GateCondition | ReviewsCondition;
  params?: (project: GateProject) => { reposWithoutCi: readonly string[] };
  enforcedFrom?: (
    project: GateProject,
    facts?: Pick<TaskGateFacts, 'reviewRule'>,
  ) => ColumnId | undefined;
}

/**
 * A column of a flow. `executor` is who runs its turn: in the dev flow who does when the column
 * has no orchestrator (`whenUnbound`), in the reviews flow an orchestrator or the operator (`kind`),
 * null when nobody does.
 */
interface FlowColumn {
  id: AnyColumnId;
  conditions: readonly FlowCondition[];
  executor: { whenUnbound: 'operator' | 'worker' } | { kind: 'orchestrator' | 'operator' } | null;
  /** Draft pull requests sort last in the column. */
  draftsLast?: true;
}

/** A flow: its columns in order, what reads the facts its rules take, and who orders a column. */
interface FlowSpec {
  id: FlowId;
  columns: readonly FlowColumn[];
  /**
   * `task-pr`: the task's linked pull request, as `readInput` reads it. `reviews-pr`: the reviews
   * task's pull request, as `reviewsFacts` reads it.
   */
  factsReader: 'task-pr' | 'reviews-pr';
  /** Whether the operator may reorder a column of the flow (`board order`). */
  operatorOrder: boolean;
}

const CONDITION_EXTRAS: Partial<Record<GateCondition, Omit<FlowCondition, 'name'>>> = {
  checks_green: {
    params: (project) => ({ reposWithoutCi: project.reposWithoutCi }),
    enforcedFrom: (project) => project.checksGate,
  },
  threads_resolved: { enforcedFrom: (project, facts) => threadsFrom(project, facts) },
};

/** The dev flow, derived from `COLUMNS`, the gate conditions and the default executor rule. */
export const DEV_FLOW: FlowSpec = {
  id: 'dev',
  columns: COLUMNS.map(({ id }): FlowColumn => ({
    id,
    conditions: isTodoGroupColumn(id)
      ? []
      : COLUMN_CONDITIONS[id].map((name) => ({ name, ...CONDITION_EXTRAS[name] })),
    executor: { whenUnbound: operatorWhenUnbound(id) ? 'operator' : 'worker' },
  })),
  factsReader: 'task-pr',
  operatorOrder: true,
};

const REVIEWS_EXECUTORS: Partial<Record<AnyColumnId, FlowColumn['executor']>> = {
  'agent-review': { kind: 'orchestrator' },
  yours: { kind: 'operator' },
};

/**
 * The reviews flow, derived from the round rules' column conditions: the agent reviews in Review
 * through an orchestrator, the operator in Yours, nobody in Author, Approved and Done. Its columns
 * keep their own order, drafts last in Review and Author.
 */
export const REVIEWS_FLOW: FlowSpec = {
  id: 'reviews',
  columns: FLOW_COLUMN_IDS.reviews.map((id): FlowColumn => ({
    id,
    conditions: (REVIEWS_COLUMN_CONDITIONS[id] ?? []).map((name) => ({ name })),
    executor: REVIEWS_EXECUTORS[id] ?? null,
    ...(id === 'agent-review' || id === 'author' ? { draftsLast: true as const } : {}),
  })),
  factsReader: 'reviews-pr',
  operatorOrder: false,
};

const FLOWS: Record<FlowId, FlowSpec> = { dev: DEV_FLOW, reviews: REVIEWS_FLOW };

/** The flow descriptor of a task. */
export function flowOf(task: { flow: FlowId }): FlowSpec {
  return FLOWS[task.flow];
}

type ModeProject = Pick<Config['projects'][number], 'dispatcher' | 'flows'>;

/**
 * Each flow's dispatcher mode in a project: dev reads `dispatcher.mode`, reviews its own block,
 * shadow without one.
 */
const MODES: Record<FlowId, (project: ModeProject) => DispatcherMode> = {
  dev: (project) => project.dispatcher.mode,
  reviews: (project) => project.flows?.reviews?.mode ?? 'shadow',
};

/**
 * The dispatcher mode of `flow` in `project`: the only reader of `dispatcher.mode` and
 * `flows.reviews.mode`.
 */
export function modeOf(project: ModeProject, flow: FlowId): DispatcherMode {
  return MODES[flow](project);
}

/** The flows `project` runs: dev always, reviews when it configures `flows.reviews`. */
export function flowsOf(project: Pick<ModeProject, 'flows'>): FlowId[] {
  return project.flows?.reviews === undefined ? ['dev'] : ['dev', 'reviews'];
}

/** Throws when `column` is not a column of `flow`; the check before every column write. */
export function assertFlowColumn(flow: FlowId, column: AnyColumnId): void {
  if (!flowOf({ flow }).columns.some((c) => c.id === column))
    throw new Error(`Column "${column}" is not in the ${flow} flow`);
}
