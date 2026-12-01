import {
  assertNever,
  columnOrchestrator,
  parseActorId,
  type ActorId,
  type AddresseeRole,
  type Config,
  type Persona,
} from '@spur-board/contracts';
import type { Selectable } from 'kysely';
import { parseAddressee } from '../domain/blocks/blocks.ts';
import type { BlockTable, TaskTable } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { curatorProject, isOperator, taskColumnOrchestrator } from './authorize.ts';
import type { CommandContext } from './commands.ts';
import { enqueueConversationOpen, enqueueConversationReply } from './outbox.ts';
import type { BlockSubject } from './subject.ts';

type Task = Selectable<TaskTable>;
type Block = Selectable<BlockTable>;

export function orchestrator(config: Config, task: Task): string | null {
  const name = taskColumnOrchestrator(config, task, task.column);
  return name === 'none' ? null : name;
}

/** The curator of a task's project; a reviews task has none, so no curator path reaches it. */
export function taskCurator(config: Config, task: Pick<Task, 'project' | 'flow'>): string | null {
  return task.flow === 'reviews' ? null : curatorProject(config, task.project);
}

/** The curator of a block's subject: its task's (`taskCurator`), or its project's. */
export function subjectCurator(config: Config, subject: BlockSubject): string | null {
  return subject.task === null
    ? curatorProject(config, subject.project)
    : taskCurator(config, subject.task);
}

/**
 * The addressee of a reviews task for `role`: a reviews task has no worker and no curator, so
 * either goes to the `agent-review` orchestrator, or to the operator when the flow has none or
 * `author` is that orchestrator. Other roles, and every role on a dev task, stay as they are.
 */
export function reviewsAddressee(
  config: Config,
  task: Pick<Task, 'project' | 'flow'>,
  role: AddresseeRole,
  author: ActorId,
): AddresseeRole {
  if (task.flow !== 'reviews' || (role !== 'worker' && role !== 'curator')) return role;
  const bound = columnOrchestrator(config, task.project, 'agent-review');
  const parsed = parseActorId(author);
  const own = parsed?.actor === 'agent' && parsed.actorRef.project === bound;
  return bound === 'none' || own ? 'operator' : 'orchestrator:agent-review';
}

/**
 * The active reviews tasks of `projects` whose agent-review orchestrator runs `actor`'s Spur
 * project: `inbox.get` lists their comments without a block to it, never to a session linked as a
 * worker.
 */
export async function orchestratedReviewTasks(
  trx: Trx,
  config: Config,
  projects: ReadonlySet<string>,
  actor: ActorId,
): Promise<Task[]> {
  const parsed = parseActorId(actor);
  if (parsed?.actor !== 'agent') return [];
  const reviewing = [...projects].filter(
    (id) => columnOrchestrator(config, id, 'agent-review') === parsed.actorRef.project,
  );
  if (reviewing.length === 0) return [];
  return trx
    .selectFrom('task')
    .selectAll()
    .where('project', 'in', reviewing)
    .where('flow', '=', 'reviews')
    .where('membership', '=', 'active')
    .execute();
}

/**
 * Whether a comment without a block by `author` on `task` is read by the reader `inbox.get`
 * lists it to: on a reviews task only when `reviewsAddressee` sends it to the orchestrator.
 */
export function reviewsReader(
  config: Config,
  task: Pick<Task, 'project' | 'flow'>,
  author: ActorId,
): boolean {
  return (
    task.flow !== 'reviews' ||
    reviewsAddressee(config, task, 'worker', author) === 'orchestrator:agent-review'
  );
}

/**
 * The role an actor speaks for on a block's subject. On a project-level block, which has no
 * column, an agent is the curator or a worker. On a reviews task a session of its `agent-review`
 * orchestrator speaks for that role in every column; any other agent has no role in the flow
 * and reads as a worker, so callers that address the author go through `answerRole` or
 * `reviewsAddressee`.
 */
export function authorRole(config: Config, subject: BlockSubject, actor: ActorId): AddresseeRole {
  if (isOperator(actor, config, subject.project)) return 'operator';
  const parsed = parseActorId(actor);
  if (parsed?.actor !== 'agent') return 'worker';
  const { task } = subject;
  if (task?.flow === 'reviews')
    return parsed.actorRef.project === columnOrchestrator(config, task.project, 'agent-review')
      ? 'orchestrator:agent-review'
      : 'worker';
  if (task !== null && parsed.actorRef.project === orchestrator(config, task))
    return `orchestrator:${task.column}`;
  return parsed.actorRef.project === subjectCurator(config, subject) ? 'curator' : 'worker';
}

/**
 * The role an answer to `author`'s block rings: its `authorRole`, or null on a reviews task when
 * the author is neither the operator nor the flow's orchestrator, as the flow has no worker and
 * no curator to ring.
 */
export function answerRole(
  config: Config,
  subject: BlockSubject,
  author: ActorId,
): AddresseeRole | null {
  const role = authorRole(config, subject, author);
  return subject.task?.flow === 'reviews' && role === 'worker' ? null : role;
}

/**
 * The addressee an answer by `answerer` to `author`'s block is stored with: its `authorRole`,
 * passed through `reviewsAddressee` on a reviews task.
 */
export function answerAddressee(
  config: Config,
  subject: BlockSubject,
  author: ActorId,
  answerer: ActorId,
): AddresseeRole {
  const role = authorRole(config, subject, author);
  return subject.task === null ? role : reviewsAddressee(config, subject.task, role, answerer);
}

function personaRole(role: AddresseeRole): Persona['role'] {
  const addressee = parseAddressee(role);
  switch (addressee.kind) {
    case 'operator':
      return 'board';
    case 'worker':
      return 'worker';
    case 'curator':
      return 'curator';
    case 'orchestrator':
      return 'orchestrator';
    default:
      return assertNever(addressee);
  }
}

export function personaFor(config: Config, subject: BlockSubject, actor: ActorId): Persona {
  if (actor === 'system') return { name: 'board', role: 'board' };
  if (actor === 'operator') return { name: 'operator', role: 'board' };
  const parsed = parseActorId(actor);
  if (parsed?.actor !== 'agent') throw new Error('Invalid actor');
  const { project } = parsed.actorRef;
  const entry = config.projects
    .flatMap((p) => p.spurProjects)
    .find((spur) => spur.name === project);
  return {
    name: entry?.displayName ?? project,
    role: personaRole(authorRole(config, subject, actor)),
    ...(entry?.icon === undefined ? {} : { icon: entry.icon }),
  };
}

export async function queueBlockOpen(
  trx: Trx,
  subject: BlockSubject,
  block: Block,
  ctx: CommandContext,
  config: Config,
): Promise<void> {
  if (authorRole(config, subject, block.author) === 'operator') return;
  const comments = await trx
    .selectFrom('comment')
    .select(['id', 'author'])
    .where('block_id', '=', block.id)
    .orderBy('id')
    .execute();
  const opened = await enqueueConversationOpen(trx, {
    blockId: block.id,
    commentId: comments[0]?.id ?? null,
    persona: personaFor(config, subject, comments[0]?.author ?? block.author),
    at: new Date(ctx.at),
  });
  if (opened === null) return;
  for (const comment of comments.slice(1)) {
    await enqueueConversationReply(trx, {
      commentId: comment.id,
      persona: personaFor(config, subject, comment.author),
      at: new Date(ctx.at),
    });
  }
}
