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
} from '@spur-board/contracts';
import { operatorWhenUnbound } from './dispatch.ts';
import { COLUMN_CONDITIONS, threadsFrom, type GateProject, type TaskGateFacts } from './gates.ts';

// The flows a task can belong to, each as a descriptor: its columns in order, each column's exit
// conditions and default executor, and the reader of its facts. The dev gates still run as code in
// `gates.ts` and `dispatch.ts`; the dev descriptor is derived from their tables, not copied.

/**
 * One exit condition of a column. `params` resolves what the condition reads from the project;
 * `enforcedFrom` is the leftmost column from which the condition holds the gate, when the project
 * moves it.
 */
export interface FlowCondition {
  name: GateCondition;
  params?: (project: GateProject) => { reposWithoutCi: readonly string[] };
  enforcedFrom?: (
    project: GateProject,
    facts?: Pick<TaskGateFacts, 'reviewRule'>,
  ) => ColumnId | undefined;
}

/** A column of a flow; `executor` is who runs its turn when the column has no orchestrator. */
interface FlowColumn {
  id: AnyColumnId;
  conditions: readonly FlowCondition[];
  executor: { whenUnbound: 'operator' | 'worker' } | null;
}

/** A flow: its columns in order and what reads the facts its gates take. */
interface FlowSpec {
  id: FlowId;
  columns: readonly FlowColumn[];
  /** `task-pr`: the task's linked pull request, as `readInput` reads it. */
  factsReader: 'task-pr' | null;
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
};

/**
 * The reviews flow: its columns only. Conditions, executors and the facts reader are undefined
 * until #950.
 */
export const REVIEWS_FLOW: FlowSpec = {
  id: 'reviews',
  columns: FLOW_COLUMN_IDS.reviews.map((id) => ({ id, conditions: [], executor: null })),
  factsReader: null,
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
