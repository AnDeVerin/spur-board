// The session sources a read asks about, by what it checks (one session, a recipient by role, a
// task's worker, a project as a whole). Each set holds configured sources only, in poll order,
// and is never empty: Spur owns every unlisted project, so an empty set means Spur. Config only;
// this module imports nothing from core, so `board-utils.ts` can use it.
import {
  projectSessionSource,
  sessionSources,
  SPUR_SOURCE_ID,
  type Config,
} from '@spur-board/contracts';

type SetConfig = Pick<Config, 'adapters' | 'projects' | 'spurProjects'>;

/**
 * The configured session sources among `wanted`, in poll order; none for a source the config no
 * longer lists, which has no state row and never completes a poll again.
 */
export function configuredSources(
  config: Pick<Config, 'adapters'>,
  wanted: Iterable<string>,
): string[] {
  const set = new Set(wanted);
  return sessionSources(config)
    .map((source) => source.id)
    .filter((id) => set.has(id));
}

/** The configured sources among `wanted`, in poll order; Spur when none is configured. */
function configured(config: Pick<Config, 'adapters'>, wanted: Iterable<string>): string[] {
  const ids = configuredSources(config, wanted);
  return ids.length === 0 ? [SPUR_SOURCE_ID] : ids;
}

/** The source the sessions of a Spur project come from; Spur for a project no entry lists. */
export function spurProjectSource(
  config: Pick<Config, 'projects' | 'spurProjects'>,
  spurProject: string,
): string {
  return projectSessionSource(config, spurProject) ?? SPUR_SOURCE_ID;
}

/**
 * Second row, a recipient by role: the source of the recipient's Spur project. `none` and
 * `operator` resolve to Spur, which the operator's sessions always come from.
 */
export function recipientSources(config: SetConfig, recipient: string): readonly string[] {
  if (recipient === 'none' || recipient === 'operator') return [SPUR_SOURCE_ID];
  return configured(config, [spurProjectSource(config, recipient)]);
}

/**
 * Third row, a task's worker: the sources of the board project's worker projects plus the
 * sources of the sessions linked to the task (`linkedSources`).
 */
export function workerSources(
  config: SetConfig,
  boardProject: string,
  linkedSources: Iterable<string>,
): readonly string[] {
  const workers = (
    config.projects.find((project) => project.id === boardProject)?.spurProjects ?? []
  )
    .filter((entry) => entry.role === 'worker')
    .map((entry) => spurProjectSource(config, entry.name));
  return configured(config, [...workers, ...linkedSources]);
}

/**
 * Fourth row, a project as a whole: the sources of every session project the project lists,
 * plus every source a read of its tasks can fall back to: Spur for a worker set with no worker
 * project and for a reviews flow with no orchestrator.
 */
export function projectSources(config: SetConfig, boardProject: string): readonly string[] {
  const project = config.projects.find((entry) => entry.id === boardProject);
  const reviews = project?.flows?.reviews;
  return configured(config, [
    ...(project?.spurProjects ?? []).map((entry) => spurProjectSource(config, entry.name)),
    ...workerSources(config, boardProject, []),
    ...(reviews === undefined ? [] : recipientSources(config, reviews.orchestrator ?? 'none')),
  ]);
}

/** The ids of the board projects whose fourth-row set holds `source`. */
export function projectsUsingSource(config: SetConfig, source: string): string[] {
  return config.projects
    .filter((project) => projectSources(config, project.id).includes(source))
    .map((project) => project.id);
}

/**
 * The union of `projectSources` over `projects`, in poll order; every configured session source
 * when `projects` is omitted.
 */
export function scopeSessionSources(
  config: SetConfig,
  projects?: readonly { id: string }[],
): readonly string[] {
  if (projects === undefined) return sessionSources(config).map((source) => source.id);
  return configured(
    config,
    projects.flatMap((project) => projectSources(config, project.id)),
  );
}

/**
 * The `meta` key of per-source state: the bare `base` for Spur, so its rows keep the keys
 * earlier releases read, and `<base>:<source>` for any other source.
 */
export function sessionMetaKey(base: string, source: string): string {
  return source === SPUR_SOURCE_ID ? base : `${base}:${source}`;
}
