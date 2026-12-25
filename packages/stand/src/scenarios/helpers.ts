// Helpers the scenario files share; kept apart from `index.ts`, which imports every scenario.
import type { Board, ScenarioFakes, Settled } from './index.ts';

const STAND_REPO = 'stand-org/board';

/**
 * The fake session provider's API: a second Spur-shaped fake that answers only once a scenario
 * lists it in `adapters.sessionSources`. The network guard refuses `.invalid` hosts, so only the
 * fake answers it.
 */
export const PROVIDER_BASE_URL = 'http://provider.stand.invalid';
/** The token the fake provider accepts, stored as `SESSION_SOURCE_TOKEN_PROVIDER`; a dummy. */
export const PROVIDER_TOKEN = 'stand-dummy-provider-token-for-tests';
/**
 * The provider's remote agent secret, stored as `SESSION_SOURCE_AGENT_SECRET_PROVIDER`; a dummy
 * of 43 characters, not the token.
 */
export const PROVIDER_AGENT_SECRET = 'stand-dummy-provider-agent-secret-for-tests';
/** The project a fake provider session gets when none is given. */
export const PROVIDER_PROJECT = 'stand-remote';

/**
 * The Spur projects of the stand project in the stand's base config. A scenario that sets
 * `stand.spurProjects` replaces the list, so it starts from this one.
 */
export const STAND_SPUR_PROJECTS = [
  { name: 'stand-worker', role: 'worker' },
  { name: 'stand-qa', role: 'orchestrator' },
] as const;

/** The open GitHub issue `number` of the stand project, as the board stores its task key. */
export const issueKey = (number: number): string => `${STAND_REPO}#${String(number)}`;

/** Opens issues 1..count, titled by `title`, in the fake. */
export async function openIssues(
  fakes: ScenarioFakes,
  count: number,
  title: (number: number) => string = (number) => `Stand issue ${String(number)}`,
): Promise<void> {
  for (let number = 1; number <= count; number += 1)
    await fakes.github('issue-open', { repo: STAND_REPO, number, title: title(number) });
}

/** Ticket `number` of the stand-jira project's Jira project, as the board stores its task key. */
export const jiraKey = (number: number): string => `STAND-${String(number)}`;

/** Creates Jira tickets STAND-1..count, titled by `title`, in the fake. */
export async function openJiraIssues(
  fakes: ScenarioFakes,
  count: number,
  title: (number: number) => string = (number) => `Stand ticket ${String(number)}`,
): Promise<void> {
  for (let number = 1; number <= count; number += 1)
    await fakes.jira('issue', { key: jiraKey(number), title: title(number) });
}

/** Settled when `problems` is empty; otherwise its lines are the diagnostics. */
export function settledUnless(problems: readonly string[]): Settled {
  return problems.length === 0 ? { ok: true } : { ok: false, diagnostics: problems };
}

/** The fake Spur sends to `session` whose text includes `text`. */
export async function sendsTo(
  fakes: ScenarioFakes,
  session: string,
  text: string,
): Promise<string[]> {
  const { sends } = (await fakes.spur('inspect')) as {
    sends: { session: string; message: string }[];
  };
  return sends
    .filter((send) => send.session === session && send.message.includes(text))
    .map(({ message }) => message);
}

/** Waits up to `ms` for the role's open turn on issue `number` whose reason is `reason`; its id. */
export async function turnOn(
  board: Board,
  role: 'worker' | 'orchestrator',
  number: number,
  reason: string,
  ms: number,
): Promise<string> {
  const task = issueKey(number);
  let id: string | undefined;
  await board.until(`${role} turn ${reason} on ${task}`, ms, async () => {
    const { turns } = await board.call(role, 'inbox.get', {});
    id = turns.find((turn) => turn.task === task && turn.reason === reason)?.id;
    return id !== undefined;
  });
  if (id === undefined) throw new Error(`no ${role} turn ${reason} on ${task}`);
  return id;
}

/** The curator entry the column notice scenarios add to the stand project's Spur projects. */
export const STAND_CURATOR = { name: 'stand-curator', role: 'curator' } as const;

/**
 * Rings the curator's column notice on `task` in `column` and waits for its send: the curator
 * session idles, so its ring goes out.
 */
export async function ringCuratorNotice(
  board: Board,
  fakes: ScenarioFakes,
  task: string,
  column: string,
): Promise<void> {
  await fakes.spur('session', { id: board.roles.curator, state: 'waiting' });
  await board.poll();
  await board.until(`curator ${column} notice`, 15_000, async () => {
    const sent = await sendsTo(fakes, board.roles.curator, `${task} ${column} notice`);
    return sent.length > 0;
  });
  await board.wait('outbox-drained');
}

/**
 * What keeps a column notice scenario unsettled: the curator's `inbox.get` must list one comment
 * on `task` naming `column`, and the task's history one delivered ring. A restore-reset starts the
 * fake Spur's sends empty, so the stored ring stands for the send the seed waited for.
 */
export async function curatorNoticeProblems(
  board: Board,
  task: string,
  column: string,
): Promise<string[]> {
  const problems: string[] = [];
  const { comments } = await board.call('curator', 'inbox.get', {});
  const listed = comments.filter((comment) => comment.task === task);
  if (listed.length !== 1 || listed[0]?.text.includes(column) !== true)
    problems.push(`curator inbox lists ${listed.map((c) => c.text).join('; ') || 'nothing'}`);
  const { events } = await board.call('operator', 'task.history', { task });
  const rung = events.filter((event) => event.kind === 'doorbell_rung').length;
  if (rung !== 1) problems.push(`${String(rung)} doorbell_rung events, not 1`);
  return problems;
}
