import type {
  ActorId,
  AddresseeRole,
  BlockType,
  ColumnId,
  Config,
  FlowId,
  GrantRule,
} from '@spur-board/contracts';
import { assertNever, columnOrchestrator, parseActorId } from '@spur-board/contracts';
import { CLOSE_MODES, closeModeHint, parseAddressee } from '../domain/blocks/blocks.ts';

export interface AuthorizationTarget {
  readonly project: string;
  readonly task: {
    readonly id: number;
    readonly column: ColumnId;
    readonly flow: FlowId;
  } | null;
  readonly block: {
    readonly type: BlockType;
    readonly author: ActorId;
    readonly addressee_role: AddresseeRole;
    /** Set on an operator conversation: only this Spur project's sessions hold the block. */
    readonly addressee_spur_project?: string | null;
  } | null;
  readonly workers: readonly {
    readonly session_id: string | null;
    readonly role: string | null;
    readonly banned: number;
  }[];
}

/** A missing target is carried past authorization so a state error cannot precede a denial.
 * `id` identifies the object actually resolved for an input ID in a batch.
 */
export type ResolvedTarget =
  | {
      readonly kind: 'found';
      readonly value: AuthorizationTarget;
      readonly id?: string;
      /** Set on an `inbox.ack` comment of the operator token: whether it is addressed to it. */
      readonly operatorComment?: boolean;
    }
  | { readonly kind: 'missing'; readonly id?: string };

export interface AuthorizationState {
  readonly config: Config;
  readonly target: ResolvedTarget;
  readonly mode?: string;
  /** The projects of an integration caller, read in the operation's transaction; else absent. */
  readonly scope?: ReadonlySet<string> | undefined;
}

export type AuthorizationDecision =
  | { readonly status: 'allowed' }
  | { readonly status: 'unresolved' }
  | {
      readonly status: 'denied';
      /** `wrong_block_type` when the caller may close the block, but not in the mode it picked. */
      readonly code: 'forbidden' | 'wrong_block_type';
      readonly hint: string;
    };

/** The target of an operation on a board project as a whole: no task, block or links. */
export function projectTarget(project: string): ResolvedTarget {
  return { kind: 'found', value: { project, task: null, block: null, workers: [] } };
}

/**
 * True for the operator token and for a session of an operator Spur project. A session acts as
 * operator on `project` only when that project lists its Spur project as operator; a board-wide
 * operator is listed in every project without its own. On no project (`null`) it acts only as
 * the board-wide operator or, without one, as an operator every board project lists.
 */
export function isOperator(actor: ActorId, config: Config, project: string | null): boolean {
  if (actor === 'operator') return true;
  const parsed = parseActorId(actor);
  if (parsed?.actor !== 'agent') return false;
  const name = parsed.actorRef.project;
  const operatorIn = (entry: Config['projects'][number]) =>
    entry.spurProjects.some((spur) => spur.name === name && spur.role === 'operator');
  const boardWide = config.spurProjects.find((entry) => entry.role === 'operator');
  if (project === null) {
    return boardWide === undefined ? config.projects.every(operatorIn) : name === boardWide.name;
  }
  const target = config.projects.find((entry) => entry.id === project);
  return target !== undefined && operatorIn(target);
}

/** The Spur project that curates one board project, or null when it has none. */
export function curatorProject(config: Config, projectId: string): string | null {
  return (
    config.projects
      .find((project) => project.id === projectId)
      ?.spurProjects.find((spur) => spur.role === 'curator')?.name ?? null
  );
}

/**
 * The orchestrator binding of `column` for a task of `flow` (`columnOrchestrator`). A reviews
 * task has an executor in `agent-review` only: in `done`, which both flows share, it has none,
 * so the dev Done orchestrator never reaches it.
 */
export function taskColumnOrchestrator(
  config: Config,
  task: { readonly project: string; readonly flow: FlowId },
  column: string,
): string {
  return task.flow === 'reviews' && column !== 'agent-review'
    ? 'none'
    : columnOrchestrator(config, task.project, column);
}

function worker(actor: ActorId, target: AuthorizationTarget): boolean {
  const parsed = parseActorId(actor);
  return (
    parsed?.actor === 'agent' &&
    target.task !== null &&
    target.workers.some(
      (link) =>
        link.session_id === parsed.actorRef.session && link.role === 'worker' && link.banned === 0,
    )
  );
}

function orchestrator(
  actor: ActorId,
  target: AuthorizationTarget,
  config: Config,
  column: ColumnId,
): boolean {
  const configured =
    target.task === null
      ? columnOrchestrator(config, target.project, column)
      : taskColumnOrchestrator(config, { project: target.project, flow: target.task.flow }, column);
  if (configured === 'operator') return isOperator(actor, config, target.project);
  const parsed = parseActorId(actor);
  return (
    parsed?.actor === 'agent' && configured !== 'none' && configured === parsed.actorRef.project
  );
}

/**
 * A curator or orchestrator project of the board project, the reviews flow's included; `none` and
 * `operator` name no project.
 */
function roleProject(name: string, projectId: string, config: Config): boolean {
  if (name === curatorProject(config, projectId)) return true;
  if (name === 'none' || name === 'operator') return false;
  const project = config.projects.find((entry) => entry.id === projectId);
  return (
    project?.columns.some((column) => column.orchestrator === name) === true ||
    project?.flows?.reviews?.orchestrator === name
  );
}

/** A worker's identity is its session; a role's outlives the session, unless it worked the task. */
function blockAuthor(actor: ActorId, target: AuthorizationTarget, config: Config): boolean {
  const author = target.block?.author;
  if (author === undefined || author === 'system') return false;
  if (author === actor) return true;
  const by = parseActorId(actor);
  const of = parseActorId(author);
  if (by?.actor !== 'agent' || of?.actor !== 'agent') return false;
  if (by.actorRef.project !== of.actorRef.project) return false;
  const worked = (session: string) =>
    target.workers.some(
      (link) => link.session_id === session && (link.role === 'worker' || link.role === 'other'),
    );
  return (
    roleProject(by.actorRef.project, target.project, config) &&
    !worked(by.actorRef.session) &&
    !worked(of.actorRef.session)
  );
}

function matches(
  rule: GrantRule,
  actor: ActorId,
  target: AuthorizationTarget,
  { config, scope }: AuthorizationState,
): boolean {
  const parsed = parseActorId(actor);
  switch (rule.grant) {
    case 'operator':
      return isOperator(actor, config, target.project);
    case 'project-agent':
      return (
        parsed?.actor === 'agent' &&
        config.projects
          .find((project) => project.id === target.project)
          ?.spurProjects.some((spur) => spur.name === parsed.actorRef.project) === true
      );
    case 'task-worker':
      return worker(actor, target);
    case 'column-orchestrator':
      return target.task !== null && orchestrator(actor, target, config, target.task.column);
    case 'task-curator':
      // A reviews task has no curator (`taskCurator`).
      return (
        target.task?.flow !== 'reviews' &&
        parsed?.actor === 'agent' &&
        parsed.actorRef.project === curatorProject(config, target.project)
      );
    case 'block-addressee': {
      if (target.block === null) return false;
      const spur = target.block.addressee_spur_project ?? null;
      if (spur !== null) return parsed?.actor === 'agent' && parsed.actorRef.project === spur;
      const addressee = parseAddressee(target.block.addressee_role);
      switch (addressee.kind) {
        case 'operator':
          return isOperator(actor, config, target.project);
        case 'curator':
          return (
            parsed?.actor === 'agent' &&
            parsed.actorRef.project === curatorProject(config, target.project)
          );
        case 'worker':
          return worker(actor, target);
        case 'orchestrator':
          return orchestrator(actor, target, config, addressee.column);
        default:
          return assertNever(addressee);
      }
    }
    case 'block-author':
      return blockAuthor(actor, target, config);
    case 'integration':
      return parsed?.actor === 'integration' && scope?.has(target.project) === true;
  }
}

/** Names the roles a caller of the agent API or the web can hold; an integration is none. */
function forbidden(rules: readonly GrantRule[]): AuthorizationDecision {
  const grants = rules.map((rule) => rule.grant).filter((grant) => grant !== 'integration');
  const roles = [...new Set(grants)].join(', ') || 'none';
  return { status: 'denied', code: 'forbidden', hint: `Allowed role: ${roles}.` };
}

/** Evaluate catalog grants against a trusted actor and the target's current board state. */
export function authorize(
  grants: 'any' | readonly GrantRule[],
  actor: ActorId,
  state: AuthorizationState,
): AuthorizationDecision {
  if (grants === 'any') return { status: 'allowed' };
  const rules = grants.filter((rule) => rule.mode === undefined || rule.mode === state.mode);
  if (state.target.kind === 'missing') {
    if (rules.some((rule) => rule.grant === 'operator' && isOperator(actor, state.config, null))) {
      return { status: 'allowed' };
    }
    return rules.every((rule) => rule.grant === 'operator')
      ? forbidden(rules)
      : { status: 'unresolved' };
  }
  const target = state.target.value;
  const { block } = target;
  const fits = (rule: GrantRule) =>
    rule.blockTypes === undefined || (block !== null && rule.blockTypes.includes(block.type));
  const holds = (rule: GrantRule) =>
    (rule.flows === undefined || (target.task !== null && rule.flows.includes(target.task.flow))) &&
    matches(rule, actor, target, state);
  if (rules.some((rule) => fits(rule) && holds(rule))) return { status: 'allowed' };
  if (block === null) return forbidden(rules);

  // Never name a role the caller holds: when the block's type is what refuses the mode, name the
  // modes the caller can use instead, or else only the roles that could close this type.
  const mistyped = rules.some((rule) => !fits(rule) && holds(rule));
  const fitting = rules.filter(fits);
  if (mistyped || fitting.length === 0) {
    const usable = grants.filter((rule) => fits(rule) && holds(rule)).map((rule) => rule.mode);
    const modes = CLOSE_MODES.filter((mode) => usable.includes(mode));
    if (modes.length > 0) {
      return { status: 'denied', code: 'wrong_block_type', hint: closeModeHint(block.type, modes) };
    }
  }
  if (!mistyped) return forbidden(rules);
  return forbidden(fitting.length > 0 ? fitting : grants.filter(fits));
}
