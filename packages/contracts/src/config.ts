import { z } from 'zod';
import {
  ALL_COLUMNS,
  APPROVAL_RULES,
  CHECKS_GATE_COLUMNS,
  COLUMNS,
  COLUMN_IDS,
  DISPATCHER_MODES,
  FLOW_COLUMN_IDS,
  REQUIRED_COLUMN_IDS,
  TODO_GROUP_COLUMN_IDS,
  type AddresseeSource,
  type ApprovalRule,
  type ColumnBindingSource,
  type ColumnId,
  type OperatorBindingSource,
} from './enums.ts';

/**
 * The daemon's default loopback port. It sits above 4310-4399, a margin the board keeps for
 * Spur's server port 4310 and the ports from 4311 upward that Spur's MCP port takes. It also
 * avoids Spur's web UI port 5555, its Playwright sidecars 8730-8799 and the Linux ephemeral
 * range 32768-60999.
 */
export const DEFAULT_HTTP_PORT = 4777;
export const DEFAULT_STAND_PORT_RANGE = { min: 4780, max: 4799 } as const;
export const DEFAULT_SLACK_APP_NAME = 'spur-board';
export const DEFAULT_SLACK_COMMAND = '/board';
/**
 * The journal project of board-wide events that belong to no configured project: token
 * lifecycle, unknown Spur states and denials with no resolvable project. It sits outside the
 * project id pattern, so no configured project can take it.
 */
export const RESERVED_PROJECT = '_board';

export const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

const nonEmpty = z.string().min(1);
const githubLogin = z.string().regex(/^[A-Za-z0-9-]{1,39}$/, 'Expected a GitHub login');
/** A GitHub login that is not `none`, which the issues listing reads as "no assignee". */
const githubAssignee = z
  .string()
  .regex(/^(?![Nn][Oo][Nn][Ee]$)[A-Za-z0-9-]{1,39}$/, 'Expected a GitHub login other than none');
/** A GitHub repository as `owner/name`. */
export const repoSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'Expected owner/name');

/** Adds an issue at `[i, key]` for each element whose `key` repeats an earlier one. */
function rejectDuplicates<T>(
  items: readonly T[],
  key: keyof T & string,
  label: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<unknown>();
  items.forEach((item, i) => {
    const value = item[key];
    if (seen.has(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, key],
        message: `Duplicate ${label}: ${JSON.stringify(value)}`,
      });
    }
    seen.add(value);
  });
}

const LOOPBACK_IPV4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * False for an `http:` URL whose host is not loopback: such a URL would carry credentials in
 * clear text. Loopback is `localhost`, 127.0.0.0/8 or `[::1]` after WHATWG normalization; no DNS.
 */
export function plainHttpAllowed(url: URL): boolean {
  if (url.protocol !== 'http:') return true;
  const host = url.hostname;
  return host === 'localhost' || host === '[::1]' || LOOPBACK_IPV4.test(host);
}

/** Check raw syntax before URL normalization can hide a slash, whitespace or backslash. */
function validOrigin(value: string, port?: number, allowHttp = false): boolean {
  const resolved = port === undefined ? value : value.replaceAll('{port}', String(port));
  if (!/^https?:\/\/[^/\\\s?#@{}]+$/i.test(resolved)) return false;
  try {
    const url = new URL(resolved);
    return url.username === '' && url.password === '' && (allowHttp || plainHttpAllowed(url));
  } catch {
    return false;
  }
}

// Checked through refine so the generated docs carry no long patterns.
const ipAddress = z.union([z.ipv4(), z.ipv6()]);
const hostName = z.hostname();

/** The host as a URL prints it (`127.2` becomes `127.0.0.2`), or undefined when it is not one. */
function canonicalHost(host: string): string | undefined {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return undefined;
  }
}

const originError =
  'Expected a bare HTTP/HTTPS origin; HTTP requires loopback, with no path, trailing slash, query, fragment, credentials or invalid placeholders';
const concreteOrigin = z.string().refine((value) => validOrigin(value, undefined, true), {
  error:
    'Expected a bare HTTP/HTTPS origin with no path, trailing slash, query, fragment, credentials or placeholders',
});

const jiraTracker = z.strictObject({
  type: z
    .literal('jira')
    .describe(
      'jira: tasks come from the Jira issues jql returns, read with JIRA_EMAIL and JIRA_API_TOKEN from secrets.env.',
    ),
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .refine(
      (value) => {
        try {
          return plainHttpAllowed(new URL(value));
        } catch {
          return true;
        }
      },
      {
        error:
          'Use https: for the Jira URL; http: is allowed only on a loopback host (localhost, 127.0.0.0/8, ::1) because it receives your Jira credentials',
      },
    )
    .describe('Jira site URL. https:, or http: only on a loopback host.'),
  jql: nonEmpty.describe(
    'Jira search whose issues become tasks in To Do. A task whose issue leaves the result is flagged out of filter while it has an open PR or a live session, and is archived otherwise, once Spur, the tracker and every repo have a complete poll since its last change and none of them is blind; a task added or removed by hand is left alone.',
  ),
  doneStatuses: z
    .array(nonEmpty.describe('A Jira status name, spelled exactly as in Jira.'))
    .min(1)
    .describe(
      'Jira statuses that mean done. A task whose issue is in one of them and that has no open PR is archived on the next archive.doneWeekday, once every repo has a complete poll since its last change. Each name must exist in every projectKeys project, or the Jira poll fails with a config error.',
    ),
  readyStatuses: z
    .array(nonEmpty.describe('A Jira status name, spelled exactly as in Jira.'))
    .min(1)
    .describe(
      'Jira statuses that mean ready for development. The board checks only that each name exists in every projectKeys project; the Jira poll fails with a config error otherwise.',
    ),
  projectKeys: z
    .array(
      z
        .string()
        .regex(/^[A-Z][A-Z0-9_]*$/, 'Expected a Jira project key like PROJ')
        .describe('A Jira project key in capitals, such as PROJ.'),
    )
    .default([])
    .describe(
      "Keys of this board project's Jira projects, such as PROJ. A PR names its task by one of these keys, and doneStatuses and readyStatuses are checked in each of these projects. A task key such as PROJ-12 belongs to the one board project whose list holds its prefix; an empty list takes every Jira key, and a key that several projects take belongs to none. The Jira poll fails with a config error while the list is empty.",
    ),
});

/** Capture groups of a pattern that compiles without flags, or `undefined` when it does not. */
function captureGroups(pattern: string): number | undefined {
  try {
    new RegExp(pattern);
    // Compiled alone first, so the pattern's tail cannot escape or close the wrapper.
    return (new RegExp(`(?:${pattern})|`).exec('')?.length ?? 1) - 1;
  } catch {
    return undefined;
  }
}

/** Where a PR in the tracker repository can name its issue, in the default priority order. */
const LINK_SOURCES = ['closing', 'branch', 'title'] as const;

/**
 * The `projects[].link` defaults. A Jira project whose `link` field equals its default here
 * treats it as unset and finds every `tracker.projectKeys` key in that text instead.
 */
export const DEFAULT_LINK = {
  sources: LINK_SOURCES,
  branchPattern: '^[A-Za-z]+-([1-9][0-9]*)',
  titlePattern: '^[a-z]+(?:\\([^)]*\\))?!?: #([1-9][0-9]*)',
} as const;

/** A `link` pattern: compiles, starts with `^` and has exactly one capture group. */
function linkPattern(fallback: string, description: string) {
  return nonEmpty
    .superRefine((pattern, ctx) => {
      if (!pattern.startsWith('^') || captureGroups(pattern) !== 1)
        ctx.addIssue({
          code: 'custom',
          message:
            'Expected a regular expression that starts with ^ and has exactly one capture group',
        });
    })
    .default(fallback)
    .describe(description);
}

const githubIssuesTracker = z
  .strictObject({
    type: z
      .literal('github-issues')
      .describe(
        'github-issues: tasks come from the open issues of tracker.repo, narrowed by label or milestone and by author and assignee when set, read with GITHUB_TOKEN.',
      ),
    repo: repoSlugSchema.describe(
      'Repository as owner/name whose open issues become tasks. PRs link to its issues only in this repository, so list it in repos too.',
    ),
    label: nonEmpty
      .describe(
        'Only open issues with this label become tasks. Set at most one of label and milestone; with neither, every open issue of tracker.repo (by tracker.author and tracker.assignee when set) becomes a task.',
      )
      .optional(),
    milestone: nonEmpty
      .describe(
        'Only open issues in the milestone with this title become tasks. Set at most one of label and milestone; with neither, every open issue of tracker.repo (by tracker.author and tracker.assignee when set) becomes a task.',
      )
      .optional(),
    author: githubLogin
      .describe(
        'Only open issues opened by this GitHub login become tasks, read with the creator filter of the issues listing; the login matches in any letter case. Combines with label or milestone: an issue must match both. Set it when the board reads a shared repository as a contributor and only your own issues should be tasks. An issue opened by another login leaves the filter: its task is flagged out of filter while it has an open PR or a live session, and is archived otherwise, once Spur, the tracker and every repo have a complete poll since its last change and none of them is blind; a task added or removed by hand is left alone. Remove the key before board rollback to a release without it.',
      )
      .optional(),
    assignee: githubAssignee
      .describe(
        'Only open issues assigned to this GitHub login become tasks, read with the assignee filter of the issues listing; an issue with several assignees matches when the login is any of them, in any letter case. Combines with label or milestone and with author: an issue must match each key set. Set it to take issues of a repository you do not own by assigning them to yourself; the login must be assignable in tracker.repo, or no issue matches. An issue unassigned from this login leaves the filter: its task is flagged out of filter while it has an open PR or a live session, and is archived otherwise, once Spur, the tracker and every repo have a complete poll since its last change and none of them is blind; a task added or removed by hand is left alone. An issue assigned later becomes a task on the next poll. A login GitHub does not know makes the tracker source fail with a config error. none in any letter case is refused: the issues listing reads it as issues with no assignee. Remove the key before board rollback to a release without it.',
      )
      .optional(),
  })
  .superRefine((tracker, ctx) => {
    if (tracker.label !== undefined && tracker.milestone !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['label'],
        message: 'Set at most one of label or milestone',
      });
    }
  });

const spurProject = z.strictObject({
  name: nonEmpty.describe(
    'The name of the project in Spur. A Spur project can be listed under several board projects with one role in each; in each board project its sessions hold only the role that project gives it.',
  ),
  role: z
    .enum(['worker', 'operator', 'curator', 'orchestrator'])
    .describe(
      "worker: sessions of this Spur project may link to this project's tasks through their PR or branch. operator: sessions act as the operator of this board project only. orchestrator: sessions execute named columns and never become task workers. curator: sessions answer the questions no column orchestrator takes and escalate the rest to the operator; a board project has at most one.",
    ),
  shortName: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9_-]{0,31}$/,
      'Expected a short name of lowercase letters, digits, _ and -, starting with a letter or digit, at most 32 characters',
    )
    .optional()
    .describe(
      "The name the operator types as @<shortName> at the start of a new message in the orchestrators channel to start a conversation with this Spur project's live session. Unique across the board; every entry of the same Spur project sets the same value or leaves it out.",
    ),
  displayName: nonEmpty
    .max(80)
    .optional()
    .describe(
      "The name Slack messages this Spur project's sessions write are posted under: block threads and replies, and a curator's answer lines in the feed. Defaults to the Spur project name. Every entry of the same Spur project sets the same value or leaves it out.",
    ),
  icon: z
    .string()
    .regex(/^:[a-z0-9_+'-]+:$/, 'Expected an emoji shortcode such as :owl:')
    .optional()
    .describe(
      'The emoji shortcode, such as :owl:, shown on those messages instead of the role icon. Every entry of the same Spur project sets the same value or leaves it out.',
    ),
  sessionSource: z
    .string()
    .optional()
    .describe(
      'The adapters.sessionSources name the sessions of this project come from; left out, they come from Spur. Every entry of the same Spur project sets the same value or leaves it out. Not allowed for role operator. Changing it ends the live sessions of the project as vanished.',
    ),
});

const DEFAULT_CYCLE_LIMIT = 10;
const DEFAULT_COURSE_CHECK = 3;

/** The message for a string that is no dev column: another flow's column, or unknown. */
function columnIdError(input: string): string {
  const flow = ALL_COLUMNS.find((column) => column.id === input)?.flows.find((id) => id !== 'dev');
  return flow === undefined
    ? `Unknown column ${JSON.stringify(input)}: custom columns arrive with custom matchers and are not supported yet. Built-in columns: ${COLUMN_IDS.join(', ')}`
    : `Column ${JSON.stringify(input)} belongs to the ${flow} flow, which no project enables yet. Dev flow columns: ${COLUMN_IDS.join(', ')}`;
}

/**
 * A built-in dev column id; another flow's column names its flow, and an unknown string names
 * the built-in columns.
 */
const columnId = z.enum(COLUMN_IDS, {
  error: (issue) => (typeof issue.input === 'string' ? columnIdError(issue.input) : undefined),
});

/** The reviews flow column a board-wide orchestrator may list besides the dev columns. */
const BOARD_WIDE_REVIEWS_COLUMN = 'agent-review';

/**
 * A column a board-wide orchestrator executes: a built-in dev column or the reviews flow's
 * agent-review; another reviews column names agent-review.
 */
const boardWideColumnId = z.enum([...COLUMN_IDS, BOARD_WIDE_REVIEWS_COLUMN], {
  error: (issue) => {
    if (typeof issue.input !== 'string') return undefined;
    const flow = ALL_COLUMNS.find((column) => column.id === issue.input)?.flows;
    return flow?.includes('reviews') === true
      ? `Column ${JSON.stringify(issue.input)} of the reviews flow takes no board-wide orchestrator: of the reviews columns only ${BOARD_WIDE_REVIEWS_COLUMN} does`
      : columnIdError(issue.input);
  },
});

/** A GitHub Project as `owner/number`, the owner's login and the Project number. */
const githubProjectRef = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[1-9][0-9]*$/, 'Expected owner/number, such as example-org/3');

const trackerColumnSource = z.strictObject({
  type: z
    .literal('tracker')
    .describe(
      'tracker: the board places idle Todo-group tasks between todo and ready-for-dev from the status of their issue in a GitHub Project, read on every poll with GITHUB_TOKEN (scope read:project). An issue whose field has the value moves to ready-for-dev; one that loses it, leaves the Project or is archived there moves back to todo. Tasks with started work, and triage, are never moved. Manual moves into or out of ready-for-dev are refused with column_mirrored. A failed or incomplete read moves nothing. Only on the ready-for-dev column of a github-issues project.',
    ),
  project: githubProjectRef.describe(
    'The GitHub Project as owner/number: the user or organization login that owns it and its number from the Project URL.',
  ),
  field: nonEmpty.describe(
    'Name of the single-select field of the Project to read, such as Status.',
  ),
  value: nonEmpty.describe(
    'The option of field that places a task in ready-for-dev, such as Ready; matched to an option name exactly, letter case included.',
  ),
});

const columnConfig = z.strictObject({
  id: columnId.describe('The built-in column this entry configures.'),
  enabled: z
    .boolean()
    .default(true)
    .describe(
      'false skips the column: tasks move past it and its exit condition is not checked. todo, dev and done cannot be disabled.',
    ),
  orchestrator: nonEmpty
    .default('none')
    .describe(
      "Who takes the column's turns. none: in Dev the task's live worker session, else the operator; in Done a wrap-up turn for the live worker, else no turn; in Review, Product Review, QA and Ready to Merge the operator; External Review waits for approval with no turn. operator: the operator, who also gets the questions asked in the column. Otherwise the name of a spurProjects entry with role orchestrator or curator whose sessions orchestrate the column and get the questions others ask in it. A column left at none, and enabled, takes the top-level spurProjects orchestrator that lists it.",
    ),
  cycleLimit: z
    .int()
    .min(1)
    .default(DEFAULT_CYCLE_LIMIT)
    .describe(
      'How many times a task may return to Dev from this column before the board stops it for the operator. Returns by the column executor, for external comments and for unresolved review threads count, a changes-requested review included (it is an external comment, not a separate return); a conflict, red CI and a draft do not.',
    ),
  courseCheck: z
    .int()
    .min(0)
    .default(DEFAULT_COURSE_CHECK)
    .describe(
      "How many returns to Dev from this column, counted as for cycleLimit, before the board holds the task and asks courseCheckTo (by default the curator, or the operator when the project has no curator) to check its course. The answer resets the count and reaches the worker as a task comment. 0 turns the check off; cycleLimit is checked first. With External Review enabled, returns for external comments from any column, and each external change request on a new PR head while the task is in Dev (once per head), count toward External Review's courseCheck instead of this column's; cycleLimit still counts them per column.",
    ),
  courseCheckTo: nonEmpty
    .optional()
    .describe(
      "Who answers this column's course check: operator, the curator's name, or the name of a column orchestrator listed in this project's spurProjects; a board-wide orchestrator is refused. Without it, the curator, or the operator when the project has no curator. When the addressee has no live session the question moves to the operator; a conductor that is rung and does not answer keeps it, and the operator gets an item.",
    ),
  requireResolvedThreads: z
    .boolean()
    .optional()
    .describe(
      "true: a task leaves this column, and every column right of it, only when its PR has no unresolved review thread; an unresolved one sends it back to Dev, and the worker's Dev turn lists each thread. Outdated threads count; a thread counts until someone resolves it, whoever wrote it. Defaults to true on ready-to-merge and false elsewhere; allowed on dev through ready-to-merge.",
    ),
  approvalRule: z
    .enum(APPROVAL_RULES)
    .optional()
    .describe(
      "What lets a task leave External Review. any-approval, the default: an approval by someone other than operatorGithubLogin and no changes requested by one. github-rules: that, and GitHub's review rule for the PR's base branch, from branch protection and rulesets, met on the PR's head: no changes requested (GitHub's review decision counts only once the merge state is computed), a required check completed, or, when none is required, every check except skipped ones green and at least one (no checks at all also counts); and the merge not blocked. A required check, one GitHub marks required or a context the rule lists, pending or without a run GitHub marks required holds the head on CI unless the merge state is clean, unstable or has hooks. Only on the external-review column; a disabled one ignores it.",
    ),
  quietAfterMs: z
    .int()
    .min(0)
    .optional()
    .describe(
      'How long a task may wait in External Review with an open PR and no new external review round before the board raises one operator item (external-quiet:) for it, in milliseconds. The wait runs from the latest of the task entering the column, the last Dev submit or arrival of the current PR head, the linking or reopening of the PR, and the last external review on the PR. While the PR source is blind or stale no item is raised and a raised one stays; that time still counts. A new external review, a new head or leaving the column clears the item. A signal only: it moves nothing and opens no turn. 0 or unset turns it off; else at least 300000 (5 minutes). Only on the external-review column; a disabled one ignores it.',
    ),
  quietTurnAfterMs: z
    .int()
    .min(1)
    .optional()
    .describe(
      'How long the orchestrator session holding a turn of this column may sit quiet at its prompt before the board reminds it, then raises a stuck-turn anomaly, in milliseconds. Defaults to health.idleInDevAfterMs. Named orchestrator only: allowed on an enabled column whose orchestrator is a Spur project, set here or filled board-wide; a worker or operator turn left in the column keeps health.idleInDevAfterMs.',
    ),
  noRecipientAfterMs: z
    .int()
    .min(1)
    .optional()
    .describe(
      "How long an untaken turn of this column may wait with no live session to ring before the board raises one operator item for the project and column, in milliseconds. The time runs from the later of the turn ring's creation and the moment the last session that could take it stopped being a recipient: the first of its end, leaving Spur's list or reaching a finished state (stopped, killed, errored or completed), so later changes in the same gap do not move it. Sessions that could take it are those of the column's Spur project and the task's linked orchestrator; a linked orchestrator Spur stopped for silence (stop reason stale_timeout) stays one, since a send relaunches it. Defaults to 600000 (10 minutes). Allowed on an enabled column whose orchestrator is a Spur project, set here or filled board-wide, and on a column that sets notify, where it is how long a column notice may wait with no session of the notify project to ring before the board raises a notice-no-session: operator item.",
    ),
  notify: nonEmpty
    .optional()
    .describe(
      "The Spur project the board tells when a dev-flow task enters this column: a spurProjects name of this project with role curator or orchestrator; a board-wide orchestrator is refused. Only on the ready-for-dev and done columns, and only in dispatcher mode on. Each visit of the column gets one notice: a system comment on the task and a ring to a session of that Spur project (one linked to the task as orchestrator, else its newest live session), which reads it in board inbox and acks it there. On ready-for-dev the notice comes on entry; on done once no live worker session is linked to the task and the worker's wrap-up turn, if any, is closed. A notice is not a turn: there is nothing to submit and it holds nothing. Leaving the column or an archive withdraws an unread one. Setting notify, or switching dispatcher.mode to on, rings no task already in the column. Unset by default. A board CLI or daemon older than this release cannot read a config file that sets it: remove it before board rollback to such a release, or the restored daemon refuses the config, and also remove noRecipientAfterMs from this column when notify is the only reason it is allowed there.",
    ),
  source: z
    .union([
      z
        .literal('manual')
        .describe('manual: the operator moves tasks into and out of the column, the default.'),
      trackerColumnSource,
    ])
    .optional()
    .describe(
      'Where ready-for-dev takes its tasks from: manual (the default), or a GitHub Project field mirrored by the board. Only on the ready-for-dev column.',
    ),
});

/** The default of `projects[].columns[].noRecipientAfterMs`. */
export const DEFAULT_NO_RECIPIENT_AFTER_MS = 600_000;

const TURN_TIMING_KEYS = ['quietTurnAfterMs', 'noRecipientAfterMs'] as const;

type ColumnConfig = z.output<typeof columnConfig>;

/**
 * The approval rule of a project's External Review: github-rules only when its enabled
 * external-review column sets it, else any-approval.
 */
export function approvalRuleOf(project: {
  columns: readonly Pick<ColumnConfig, 'id' | 'enabled' | 'approvalRule'>[];
}): ApprovalRule {
  const column = project.columns.find((entry) => entry.id === 'external-review');
  return column?.enabled === true && column.approvalRule === 'github-rules'
    ? 'github-rules'
    : 'any-approval';
}

/** The least non-zero `projects[].columns[].quietAfterMs`: 5 minutes. */
export const MIN_EXTERNAL_QUIET_AFTER_MS = 300_000;

/**
 * How long a task waits in a project's External Review without a new external round before the
 * board raises an operator item: the enabled external-review column's quietAfterMs, else 0 (off).
 */
export function externalQuietAfterMs(project: {
  columns: readonly Pick<ColumnConfig, 'id' | 'enabled' | 'quietAfterMs'>[];
}): number {
  const column = project.columns.find((entry) => entry.id === 'external-review');
  return column?.enabled === true ? (column.quietAfterMs ?? 0) : 0;
}

/** The GitHub Project status a project's ready-for-dev mirrors, with its owner and number. */
export interface ReadyMirror {
  /** The Project as configured, `owner/number`. */
  project: string;
  owner: string;
  number: number;
  field: string;
  value: string;
}

/**
 * The GitHub Project status a project's ready-for-dev column mirrors: set only when the column
 * is enabled and sets a tracker source on a github-issues project, else undefined (manual).
 */
export function readyMirrorOf(project: {
  tracker: { type: string };
  columns: readonly Pick<ColumnConfig, 'id' | 'enabled' | 'source'>[];
}): ReadyMirror | undefined {
  const column = project.columns.find((entry) => entry.id === 'ready-for-dev');
  const source = column?.source;
  if (
    column?.enabled !== true ||
    typeof source !== 'object' ||
    project.tracker.type !== 'github-issues'
  )
    return undefined;
  const [owner = '', number = ''] = source.project.split('/');
  return {
    project: source.project,
    owner,
    number: Number(number),
    field: source.field,
    value: source.value,
  };
}

/** Columns a task never leaves through the Dev gate, so they cannot require resolved threads. */
const NO_THREAD_GATE: ReadonlySet<ColumnConfig['id']> = new Set([...TODO_GROUP_COLUMN_IDS, 'done']);

/** The columns that may set `notify`. */
const NOTICE_COLUMNS: ReadonlySet<ColumnConfig['id']> = new Set(['ready-for-dev', 'done']);

/**
 * The board rules: required columns present and enabled, resolved threads required only from Dev
 * to Ready to Merge, built-ins in canonical order.
 */
function checkBoard(items: readonly ColumnConfig[], ctx: z.RefinementCtx): void {
  rejectDuplicates(items, 'id', 'column', ctx);
  for (const required of REQUIRED_COLUMN_IDS) {
    const i = items.findIndex((item) => item.id === required);
    if (i === -1) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: `Missing required column ${JSON.stringify(required)}`,
      });
    } else if (!items[i]?.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'enabled'],
        message: `Required column ${JSON.stringify(required)} cannot be disabled`,
      });
    }
  }
  items.forEach((item, i) => {
    if (item.approvalRule !== undefined && item.id !== 'external-review') {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'approvalRule'],
        message: `Column ${JSON.stringify(item.id)} cannot set approvalRule: approvalRule is allowed only on the external-review column`,
      });
    }
    if (item.quietAfterMs !== undefined && item.id !== 'external-review') {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'quietAfterMs'],
        message: `Column ${JSON.stringify(item.id)} cannot set quietAfterMs: quietAfterMs is allowed only on the external-review column`,
      });
    } else if (
      item.quietAfterMs !== undefined &&
      item.quietAfterMs > 0 &&
      item.quietAfterMs < MIN_EXTERNAL_QUIET_AFTER_MS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'quietAfterMs'],
        message: 'quietAfterMs must be 0 (off) or at least 300000 (5 minutes)',
      });
    }
    if (item.source !== undefined && item.id !== 'ready-for-dev') {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'source'],
        message: `Column ${JSON.stringify(item.id)} cannot set source: source is allowed only on the ready-for-dev column`,
      });
    }
    if (item.notify !== undefined && !NOTICE_COLUMNS.has(item.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'notify'],
        message: `Column ${JSON.stringify(item.id)} cannot set notify: notify is allowed only on the ready-for-dev and done columns`,
      });
    }
    if (item.id === 'ready-for-dev' && typeof item.source === 'object' && !item.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'source'],
        message:
          'Column "ready-for-dev" cannot mirror a GitHub Project while disabled: set enabled: true or remove source',
      });
    }
    if (item.requireResolvedThreads === true && NO_THREAD_GATE.has(item.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'requireResolvedThreads'],
        message: `Column ${JSON.stringify(item.id)} cannot require resolved threads: set it on a column from dev to ready-to-merge`,
      });
    }
  });
  let previous = -1;
  items.forEach((item, i) => {
    const position = FLOW_COLUMN_IDS.dev.indexOf(item.id);
    if (position < previous) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'id'],
        message: `Column ${JSON.stringify(item.id)} is out of order: built-in columns go in the order ${FLOW_COLUMN_IDS.dev.join(', ')}`,
      });
    }
    previous = Math.max(previous, position);
  });
}

/** One path segment with an optional trailing `/`: a top-level directory or root file name. */
const APPROVAL_WATCH_ENTRY = /^[^/\s]+\/?$/;

/** How the reviews flow picks the verdict of a review; `auto` is the only level for now. */
const REVIEW_VERDICT_LEVELS = ['auto'] as const;

/** The reviews flow of a project: review requests to the operator, not the project's own PRs. */
const reviewsFlow = z.strictObject({
  mode: z
    .enum(DISPATCHER_MODES)
    .default('shadow')
    .describe(
      'The dispatcher mode of the reviews flow, apart from dispatcher.mode, which stays the mode of the dev flow. shadow, the default: the board records where each reviews task would go and opens no turn. on: the board moves reviews tasks and hands out their turns. The daemon reads the mode at start, so a change takes effect after a restart.',
    ),
  orchestrator: nonEmpty
    .optional()
    .describe(
      "The Spur project that executes the reviews flow's agent-review column: a spurProjects name of this board project with role orchestrator, not the curator. In mode on it gets one turn per due review round, and one per round the operator asks for with review.round. Without this key, a board-wide spurProjects orchestrator that lists agent-review in its columns; without either, reviews tasks still move and no turn opens.",
    ),
  reviewerLogin: githubLogin
    .optional()
    .describe(
      'The GitHub login whose review requests and reviews belong to the reviews flow. Without this key, operatorGithubLogin.',
    ),
  teams: z
    .array(
      z
        .string()
        .regex(
          /^[^\s/]+$/,
          'Expected a team slug without the organization: drop the org/ prefix, as in core',
        )
        .describe('A GitHub team slug, such as core, without the organization.'),
    )
    .default([])
    .describe(
      'GitHub team slugs whose review requests also belong to the reviews flow, matched without case against the slug of a pending team or enterprise-team request. Without this key, none.',
    ),
  waitAfterMs: z
    .int()
    .min(0)
    .default(900_000)
    .describe(
      'How long a due review round may stay unstarted before the board raises an operator item (review-wait:) and marks its request as waiting, in milliseconds: the waits mark on its card in the web UI and review.waitsSince in board status --detail. Also how long a verdict of ours on GitHub (approved, changes requested or dismissed, not a comment) may lack the report of its running round before the board raises an operator item (review-unreported:). 0 turns all of it off.',
    ),
  cancelAfterMs: durationMs(
    300_000,
    'How long a cancellation stays unconfirmed before the board raises an operator item for it,',
  ),
  roundOnNewHeadAfterApprove: z
    .boolean()
    .default(true)
    .describe(
      'true, the default: a new PR head after reviewerLogin approved starts a new review round. false: a new head after the approval starts none.',
    ),
  verdictLevel: z
    .enum(REVIEW_VERDICT_LEVELS, {
      error: (issue) =>
        typeof issue.input === 'string'
          ? `verdictLevel ${JSON.stringify(issue.input)} is not allowed: use one of ${REVIEW_VERDICT_LEVELS.join(', ')}`
          : `verdictLevel must be one of ${REVIEW_VERDICT_LEVELS.join(', ')}`,
    })
    .default('auto')
    .describe(
      'How much the reviewer agent decides about the verdict of its review. auto is the default and the only value for now.',
    ),
});

/** A `projects[].repos` entry in its object form. */
const repoObject = z
  .strictObject({
    repo: repoSlugSchema.describe('The repository as owner/name.'),
    watchDefaultBranch: z
      .boolean()
      .default(true)
      .describe(
        "Whether the board reads the default branch's checks in this repository and raises a default-branch item when they turn red. true is the default. Set false for a repository whose default branch you do not maintain, such as one you contribute to: the next poll clears its stored colour, so a later switch back to true starts a new episode, and board doctor does not read its default branch unless another project still watches the same repository.",
      ),
    ignoreChecks: z
      .boolean()
      .default(false)
      .describe(
        "Whether the board ignores the CI checks of pull requests in this repository. With true, checks_green and checks_not_red pass whatever the pull request's checks read, and board task --why shows the note checks ignored for this repository; red checks no longer return the task to Dev. false is the default. Set true for a repository whose CI you do not own, such as one you contribute to. reposWithoutCi is unchanged. Under approvalRule: github-rules, External Review still waits for GitHub's required checks. History and cards still show the real checks.",
      ),
  })
  .describe(
    'A repository with its settings. Use the plain owner/name form before board rollback to a version without this form.',
  );

/** A `projects[].repos` entry with its defaults filled. */
export type RepoSettings = z.output<typeof repoObject>;

/** Each repository of a project with its settings; a plain owner/name entry gets the defaults. */
export function repoSettings(project: {
  repos: readonly (string | RepoSettings)[];
}): RepoSettings[] {
  return project.repos.map((entry) =>
    typeof entry === 'string' ? repoObject.parse({ repo: entry }) : entry,
  );
}

/** The repositories of a project as owner/name, as written in the config. */
export function repoSlugs(project: { repos: readonly (string | RepoSettings)[] }): string[] {
  return project.repos.map((entry) => (typeof entry === 'string' ? entry : entry.repo));
}

const projectSchema = z
  .strictObject({
    id: z
      .string()
      .refine((id) => id !== RESERVED_PROJECT, {
        error: `"${RESERVED_PROJECT}" is reserved for board-wide journal events; choose another project id`,
        abort: true,
      })
      .regex(/^[a-z][a-z0-9-]*$/, 'Expected lowercase letters, digits and dashes')
      .describe(
        'Board project id: lowercase letters, digits and dashes, unique, not _board. It names the project on its tasks, in the journal and in its source ids such as jira:<id> and github:<id>:<repo>.',
      ),
    tracker: z.discriminatedUnion('type', [jiraTracker, githubIssuesTracker]),
    repos: z
      .array(
        z.union(
          [
            repoSlugSchema.describe('A repository as owner/name, with the default settings.'),
            repoObject,
          ],
          { error: 'Expected owner/name or an object with repo as owner/name' },
        ),
      )
      .min(1)
      .describe(
        'GitHub repositories whose PRs the board polls for this project, one source each: owner/name, or an object with repo and its settings. A done task is archived only after every listed repository has a complete poll since its last change.',
      ),
    reposWithoutCi: z
      .array(repoSlugSchema.describe('A repository from repos as owner/name, in any letter case.'))
      .default([])
      .describe(
        'Repos from repos that run no CI checks, in any letter case. In a listed repo, a PR whose check list on head is empty passes the Dev gate check condition instead of waiting in Dev. A list of only skipped checks, none of them required, still waits, and red or pending checks still count. A listed repo whose branch protection requires checks that have not reported yet also passes, so list only repos that run no checks. Without this key, a PR with no checks waits in Dev.',
      ),
    checksGate: z
      .enum(CHECKS_GATE_COLUMNS, {
        error: (issue) =>
          typeof issue.input === 'string'
            ? `checksGate ${JSON.stringify(issue.input)} is not allowed: use one of ${CHECKS_GATE_COLUMNS.join(', ')}`
            : `checksGate must be one of ${CHECKS_GATE_COLUMNS.join(', ')}`,
      })
      .default('dev')
      .describe(
        "The column whose exit requires green checks on the PR head: dev (the default), review, product-review or external-review, and the column must be enabled. Running checks, or no checks yet, hold a task only at the exit of this column. Red checks return the task to Dev from any column; a task whose turn is taken returns right after that turn's submit. A task enters ready-to-merge only with green checks. If a check still reads cancelled after workflow run selection, dev treats it as red at once. Other gate columns treat it as running until the second complete GitHub poll after that sighting (about two poll intervals), then as red. A newer run can replace it during this grace period. Only complete polls advance the count. The daemon reads the key at start, so a change takes effect after a restart.",
      ),
    approvalWatch: z
      .array(
        z
          .string({ error: 'approvalWatch entries must be strings' })
          .regex(APPROVAL_WATCH_ENTRY, {
            error: (issue) =>
              `approvalWatch entry ${JSON.stringify(issue.input)} is not allowed: use one top-level directory or root file name, such as back/ or package.json, without spaces or an inner /`,
          })
          .refine((entry) => !['.', '..'].includes(entry.replace(/\/$/, '')), {
            error: (issue) =>
              `approvalWatch entry ${JSON.stringify(issue.input)} is not allowed: name a top-level directory or root file, not . or ..`,
          })
          .describe(
            'One top-level directory (back/) or root file (package.json) of the repository. The trailing / is optional: back/ and back each match a directory or a file named back. Case-sensitive.',
          ),
        { error: 'approvalWatch must be a list of top-level directories or root files' },
      )
      .min(1, {
        error: 'approvalWatch must list at least one entry; leave the key out to watch everything',
      })
      .optional()
      .describe(
        'Top-level directories and root files whose change after an approval the board points out. For each approval of an open PR given on an older commit than the head, board status and board task list every top-level entry changed by the commits after it in changedAfter, and the entries that match this list in watchedAfter. Without the key every changed top-level entry counts as watched. A hint only: no gate, move or turn reads it. The daemon reads the key at start, so a change takes effect after a restart.',
      ),
    link: z
      .strictObject({
        sources: z
          .array(
            z
              .enum(LINK_SOURCES)
              .describe('One place a PR can name its task: closing, branch or title.'),
          )
          .min(1)
          .superRefine((sources, ctx) => {
            sources.forEach((source, i) => {
              if (sources.indexOf(source) !== i)
                ctx.addIssue({
                  code: 'custom',
                  path: [i],
                  message: `Duplicate link source: ${JSON.stringify(source)}`,
                });
            });
          })
          .default([...DEFAULT_LINK.sources])
          .describe(
            'Where a PR names its task, in priority order; the first source that yields an issue number wins (for a Jira project, an issue key). closing: issues in tracker.repo the PR closes (Closes #12 in the body, or linked in the sidebar), for PRs to the default branch only; a Jira project skips it. branch: branchPattern on the head branch. title: titlePattern on the PR title.',
          ),
        branchPattern: linkPattern(
          DEFAULT_LINK.branchPattern,
          'Regular expression that starts with ^ and whose one capture group reads the issue number from a PR head branch, such as <agent>-<number>-<slug>. Branches longer than 255 characters are not matched. For a Jira project the capture group reads the issue key, such as PROJ-12, which must use one of tracker.projectKeys in any letter case; left at the default, a Jira project finds every such key in the PR head branch.',
        ),
        titlePattern: linkPattern(
          DEFAULT_LINK.titlePattern,
          'Regular expression that starts with ^ and whose one capture group reads the issue number from a PR title, such as fix(core): #12 summary. Titles longer than 255 characters are not matched. For a Jira project the capture group reads the issue key, such as PROJ-12, which must use one of tracker.projectKeys in any letter case; left at the default, a Jira project finds every such key in the PR title.',
        ),
      })
      .prefault({})
      .describe(
        "How a project links a PR to its task. A github-issues project reads an issue number from PRs in tracker.repo; a Jira project reads an issue key with one of tracker.projectKeys from PRs in repos. Left at the defaults, a Jira project links every tracker.projectKeys key (such as PROJ-12, any letter case) in the PR title or head branch. Set the sources and patterns to the branch and PR title naming rules of the repos. The board does not enforce those rules; the repo enforces them through its CI title check and its agents' skills. board doctor compares these rules with recent PRs by operatorGithubLogin.",
      ),
    operatorGithubLogin: githubLogin.describe(
      "The GitHub account agents open PRs under. Only PRs whose author is this login link to dev tasks automatically, while board link --pr attaches any PR by hand, except an open PR a live reviews task was created for (link_conflict); with flows.reviews, PR discovery also finds PRs of other authors for review. It is not necessarily the maintainer's own account: when agents push as one account and a maintainer approves as another, set the agents' account, or no PR is discovered. Comments, reviews and approvals by this login or by a bot (GitHub App) are not external: they never return a task to Dev, approve External Review or block its approval. Every other account is external, the repo owner's and the human operator's included.",
    ),
    spurProjects: z
      .array(spurProject)
      .superRefine((items, ctx) => {
        rejectDuplicates(items, 'name', 'spur project name', ctx);
        let curator: string | undefined;
        items.forEach((item, i) => {
          if (item.role !== 'curator') return;
          if (curator !== undefined) {
            ctx.addIssue({
              code: 'custom',
              path: [i, 'role'],
              message: `Second curator ${JSON.stringify(item.name)}: ${JSON.stringify(curator)} is already the curator of this board project`,
            });
          }
          curator ??= item.name;
        });
      })
      .default([])
      .describe(
        'Spur projects whose sessions work on this board project, each with a role; at most one curator. An operator listed here replaces the top-level spurProjects operator for this project; the top-level operator listed here in another role holds only that role in this project. Board commands from a session whose Spur project is in no spurProjects list, here or top-level, are refused.',
      ),
    columns: z
      .array(columnConfig)
      .superRefine(checkBoard)
      .default(() =>
        COLUMNS.map(({ id, defaultEnabled }) => ({
          id,
          enabled: defaultEnabled,
          orchestrator: 'none',
          cycleLimit: DEFAULT_CYCLE_LIMIT,
          courseCheck: DEFAULT_COURSE_CHECK,
        })),
      )
      .describe(
        "The project's board columns in canonical order. todo, dev and done must be present and enabled. A column left out or disabled is skipped. Without this key, every built-in column is enabled with orchestrator none except triage, listed disabled. todo, triage and ready-for-dev form the Todo group: the dispatcher never moves a task between them.",
      ),
    dispatcher: z
      .strictObject({
        mode: z
          .enum(DISPATCHER_MODES)
          .default('shadow')
          .describe(
            'shadow: the board evaluates the column gates and records where each task would go in its shadow column, and opens no turn, doorbell or block; the column executor submits with the task key. on: the board moves the task between columns, hands the column executor a turn, and raises the cycle-limit and course-check blocks.',
          ),
        submitConfirmMs: durationMs(
          180_000,
          'How long the board waits to confirm a turn submit it accepted pending (no PR linked yet, or GitHub not confirming the head) before handing the turn back to its executor with the reason',
        ),
      })
      .prefault({})
      .describe(
        'How the board moves tasks between columns. The board records the mode it last ran with. The daemon reads the mode at start, so a change takes effect after a restart; a switch from shadow to on copies the shadow column of each task into its column, and a switch back to shadow closes the open turns and starts the shadow column from the column again.',
      ),
    flows: z
      .strictObject({
        reviews: reviewsFlow
          .optional()
          .describe(
            'The reviews flow: pull requests by other authors whose review is requested from reviewerLogin or one of teams. Without this key, the project has no reviews flow.',
          ),
      })
      .optional()
      .describe(
        "Flows of the project besides the dev flow, each with its own dispatcher mode. Without this key, the project has only the dev flow. The board records the mode each flow last ran with and journals a switch with the flow it applies to. With the reviews flow, PR discovery in the project repos also keeps other authors' PRs requested from reviewerLogin or a team in teams, or reviewed by reviewerLogin, and reads their requests and reviewerLogin's review in the listing. Enabling the flow or changing reviewerLogin or teams lists the repos' open PRs again once, after a restart. The pull request reads of the project repos also read review request events and the reviews by reviewerLogin, which costs more GitHub points; when those repos have team review requests, removed ones included, the GitHub token needs read:org, or their sources go blind. Each pull request found for review, unless a dev task holds it, becomes a reviews task that the round rules place in agent-review, yours, author, approved or done; yours is for a task the operator took over with review.take, until review.round hands it back to the agent. A merge, a close, a withdrawn request or a round reported skipped, the last two unless the operator took the task over after them, ends it in done with a reason that board status and board task show: merged, merged_before_review (no review of ours and no skip on the head), closed, request_withdrawn or skipped. done is not terminal in this flow: unless a dev task holds the pull request, a reopen, a new request or, after skipped, a new head places the task anew by the rules, and it stays in done only when the rules give done. The weekly archive slot archives a reviews task in done; a reopen, a new request or, after skipped, a new head brings it back the same way, but not a task the operator archived. While an unarchived dev task holds the pull request, no reviews task is created, and an ended one stays in done or archived whatever the rules give; once no dev task holds it, the next pass, or for a board-archived one the next read of the open pull request, places it by the rules. In mode on, the board opens one agent-review turn per due review round for flows.reviews.orchestrator, on the current head; review.round also opens one, or queues one round while a taken turn runs. The operator cannot take such a turn over (takeover_required); review.take takes the task over instead and cancels its taken turn. In mode on the board also raises an operator item for each stalled review (review-wait:, review-unreported:, review-missing:, review-cancel:) and, with slack.channels.feed set, posts the feed lines of the reviews flow, to slack.channels.reviews when that is set; in shadow it does neither. Reviews tasks stay stored after the key is removed and no longer block board link. Adding the key is one-way, in shadow too: from the first poll the board stores the pull request facts of the flow, review request events and the reviewer's own reviews (read since 1.7.0) and foundBy (since 1.8.0, the first release that reads them all). Removing the key and polling are no downgrade cleanup: a pull request found for review keeps that mark on later reads, and 1.8.0 is the first release that reads it. An older release refuses a database with a newer schema. board rollback across a schema change restores the backup taken before the update and loses the board changes recorded since. A downgrade by other means is unsupported: migrations are forward-only. board rollback does not restore config.yaml, and no backup undoes a review already posted on GitHub. Before board rollback to a version without reviews turns, first set flows.reviews.mode to shadow and restart, which closes the flow's turns, and make sure no reviewer is still running or about to post; only then remove the key from every project and agent-review from the columns of every board-wide spurProjects orchestrator, drop each such entry that no longer fills a column in some board project (an empty columns list included), and restart: such a version's config refuses flows.reviews.orchestrator, agent-review in columns and such entries, and one before 1.4.0 refuses the key too.",
      ),
  })
  .superRefine((project, ctx) => {
    const watched = new Map<string, string>();
    project.approvalWatch?.forEach((entry, j) => {
      const name = entry.replace(/\/$/, '');
      const first = watched.get(name);
      if (first === undefined) {
        watched.set(name, entry);
        return;
      }
      ctx.addIssue({
        code: 'custom',
        path: ['approvalWatch', j],
        message: `Duplicate approvalWatch entry ${JSON.stringify(entry)}: ${JSON.stringify(first)} already names it`,
      });
    });
    const repos = new Set(repoSlugs(project).map((repo) => repo.toLowerCase()));
    project.reposWithoutCi.forEach((repo, j) => {
      if (repos.has(repo.toLowerCase())) return;
      ctx.addIssue({
        code: 'custom',
        path: ['reposWithoutCi', j],
        message: `Repository ${JSON.stringify(repo)} is not in repos`,
      });
    });
    if (!project.columns.some((column) => column.id === project.checksGate && column.enabled))
      ctx.addIssue({
        code: 'custom',
        path: ['checksGate'],
        message: `checksGate ${JSON.stringify(project.checksGate)} names a column that is absent or disabled: use one of ${CHECKS_GATE_COLUMNS.join(', ')} whose column is enabled`,
      });
    const spurNames = new Set(
      project.spurProjects
        .filter((p) => p.role === 'orchestrator' || p.role === 'curator')
        .map((p) => p.name),
    );
    project.columns.forEach(({ orchestrator }, j) => {
      if (orchestrator === 'none' || orchestrator === 'operator' || spurNames.has(orchestrator)) {
        return;
      }
      ctx.addIssue({
        code: 'custom',
        path: ['columns', j, 'orchestrator'],
        message: `Unknown orchestrator ${JSON.stringify(orchestrator)}: use none, operator or a spurProjects name with role orchestrator or curator`,
      });
    });
    const reviewsOrchestrator = project.flows?.reviews?.orchestrator;
    if (reviewsOrchestrator !== undefined) {
      const name = JSON.stringify(reviewsOrchestrator);
      const role = project.spurProjects.find((p) => p.name === reviewsOrchestrator)?.role;
      if (role !== 'orchestrator')
        ctx.addIssue({
          code: 'custom',
          path: ['flows', 'reviews', 'orchestrator'],
          message:
            role === undefined
              ? `Unknown reviews orchestrator ${name}: use a spurProjects name with role orchestrator`
              : role === 'curator'
                ? `Reviews orchestrator ${name} is the curator: the curator takes no reviews flow turns; use a spurProjects name with role orchestrator`
                : `Reviews orchestrator ${name} has role ${role}: use a spurProjects name with role orchestrator`,
        });
    }
    project.columns.forEach(({ source }, j) => {
      if (typeof source !== 'object' || project.tracker.type === 'github-issues') return;
      ctx.addIssue({
        code: 'custom',
        path: ['columns', j, 'source'],
        message: `source type tracker needs a github-issues project: tracker ${JSON.stringify(project.tracker.type)} has no GitHub Project to mirror`,
      });
    });
    const curator = project.spurProjects.find((p) => p.role === 'curator')?.name;
    // `none` and `operator` are orchestrator sentinels, not Spur projects: a project with one of
    // those names orchestrates no column, so the check could never reach it.
    const orchestrators = new Set(
      project.columns
        .map((column) => column.orchestrator)
        .filter((name) => name !== 'none' && name !== 'operator'),
    );
    project.columns.forEach(({ courseCheckTo }, j) => {
      if (courseCheckTo === undefined || courseCheckTo === 'operator') return;
      const known = project.spurProjects.some((spur) => spur.name === courseCheckTo);
      if (known && (courseCheckTo === curator || orchestrators.has(courseCheckTo))) return;
      const name = JSON.stringify(courseCheckTo);
      ctx.addIssue({
        code: 'custom',
        path: ['columns', j, 'courseCheckTo'],
        message: known
          ? `courseCheckTo ${name} is not the curator and orchestrates no column: use operator, the curator or a column orchestrator`
          : `Unknown courseCheckTo ${name}: use operator or a spurProjects name`,
      });
    });
    project.columns.forEach(({ notify }, j) => {
      if (notify === undefined) return;
      const role = project.spurProjects.find((spur) => spur.name === notify)?.role;
      if (role === 'curator' || role === 'orchestrator') return;
      const use = 'use a spurProjects name of this project with role curator or orchestrator';
      ctx.addIssue({
        code: 'custom',
        path: ['columns', j, 'notify'],
        message:
          role === undefined
            ? `Unknown notify recipient ${JSON.stringify(notify)}: ${use}`
            : `notify recipient ${JSON.stringify(notify)} has role ${role}: ${use}`,
      });
    });
  });

/** A duration in integer milliseconds. Every duration key ends in `Ms`. */
function durationMs(fallback: number, description: string) {
  return z.int().min(1).default(fallback).describe(`${description} in milliseconds.`);
}

const MAX_POLL_INTERVAL_MS = 86_400_000;

/** Time between two polls, at most one day. */
function pollIntervalMs(fallback: number) {
  return z
    .int()
    .min(1)
    .max(MAX_POLL_INTERVAL_MS, 'Poll interval must be at most 86400000 ms (one day)')
    .default(fallback)
    .describe('Time between two polls in milliseconds.');
}

/** How often one adapter polls its source. */
function adapterSection(intervalMs: number) {
  return z.strictObject({ intervalMs: pollIntervalMs(intervalMs) }).prefault({});
}

const spurAdapterSection = z
  .strictObject({
    intervalMs: pollIntervalMs(15_000),
    baseUrl: z
      .url({ protocol: /^https?$/ })
      .default('http://127.0.0.1:4310')
      .describe('Base URL of the local Spur HTTP API.'),
  })
  .prefault({});

/** Session source names taken by the status bar buttons and panel boxes. */
const RESERVED_SESSION_SOURCE_NAMES = ['spur', 'daemon', 'github', 'jira', 'slack', 'host'];

/** One extra session source: another provider that answers the Spur session API. */
const sessionSourceEntry = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'Expected a name of lowercase letters, digits and -')
    .refine((name) => !RESERVED_SESSION_SOURCE_NAMES.includes(name), {
      error: (issue) =>
        `Session source name ${JSON.stringify(issue.input)} is reserved: ${RESERVED_SESSION_SOURCE_NAMES.join(', ')} name status bar services`,
    })
    .describe(
      'The name of the session source. The board polls it as source sessions:<name>, and a projects[].spurProjects or spurProjects entry names it in sessionSource. spur, daemon, github, jira, slack and host are reserved.',
    ),
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .describe(
      'Base URL of the provider HTTP API. It answers the Spur session API: the session list, session detail, the feed and send.',
    ),
  idPrefix: z
    .string()
    .regex(/^[A-Za-z0-9._-]+$/, 'Expected a non-empty prefix of letters, digits, ., _ and -')
    .describe(
      'The prefix every session id of this source starts with, such as prov-. A session id with this prefix belongs to this source and to no other, and Spur owns every id no prefix matches. No prefix may be a prefix of another.',
    ),
  intervalMs: pollIntervalMs(15_000),
  auth: z
    .enum(['token', 'none'])
    .default('token')
    .describe(
      'token: every call to this source carries Authorization: Bearer with the secrets.env key SESSION_SOURCE_TOKEN_<NAME>; without a usable key the source is blind with reason config. none: calls carry no credential, for a provider on loopback.',
    ),
  allowPlainHttp: z
    .boolean()
    .default(false)
    .describe(
      'Allow an http: baseUrl on a host that is not loopback. It states that the network between the two machines is trusted; it requires auth: token, and board doctor warns about it.',
    ),
});

const sessionSourcesSection = z
  .array(sessionSourceEntry)
  .superRefine((items, ctx) => {
    rejectDuplicates(items, 'name', 'session source name', ctx);
    items.forEach((item, i) => {
      // An unparsable baseUrl already has its own issue.
      if (
        URL.canParse(item.baseUrl) &&
        !item.allowPlainHttp &&
        !plainHttpAllowed(new URL(item.baseUrl))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'baseUrl'],
          message: `Session source ${JSON.stringify(item.name)} uses http: to a host that is not loopback: use https:, or set allowPlainHttp: true for a trusted network`,
        });
      }
      if (item.allowPlainHttp && item.auth === 'none') {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'allowPlainHttp'],
          message: `Session source ${JSON.stringify(item.name)} sets allowPlainHttp with auth: none: plain HTTP to another host needs auth: token`,
        });
      }
    });
    items.forEach((item, i) => {
      const other = items.find((it, j) => j !== i && item.idPrefix.startsWith(it.idPrefix));
      if (other === undefined) return;
      ctx.addIssue({
        code: 'custom',
        path: [i, 'idPrefix'],
        message: `Session source ${JSON.stringify(item.name)} idPrefix ${JSON.stringify(item.idPrefix)} starts with idPrefix ${JSON.stringify(other.idPrefix)} of ${JSON.stringify(other.name)}: prefixes must not nest`,
      });
    });
  })
  .default([])
  .describe(
    'Session sources the board reads next to Spur, each polled as source sessions:<name>. A session project with sessionSource <name> takes its sessions from that source only; a session or feed entry with a foreign id prefix or project is dropped with one warning. Moving a project to another source ends its live sessions as vanished. Before board rollback to a release without session providers, remove these keys and every sessionSource and restart the board once, so the removed sources are retired and their sessions ended.',
  );

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** A Spur project bound for every board project at once, in top-level `spurProjects`. */
const boardWideEntry = z.strictObject({
  name: spurProject.shape.name.describe(
    'The name of the project in Spur. An orchestrator must not also be listed under any projects[].spurProjects; an operator may be listed there only in another role, which it then holds in that board project instead. none and operator are reserved.',
  ),
  role: z
    .enum(['orchestrator', 'operator'])
    .describe(
      "orchestrator: sessions execute the listed columns in every board project that enables the column and leaves its orchestrator at none. operator: sessions act as the operator of every board project that lists neither an operator of its own nor this Spur project; a project's own operator acts only in its project. At most one operator.",
    ),
  columns: z
    .array(
      boardWideColumnId.describe(
        'A built-in dev column this orchestrator executes, or agent-review, the column of the reviews flow.',
      ),
    )
    .optional()
    .describe(
      'Required for role orchestrator, not allowed for operator. The columns it executes board-wide. A project column whose orchestrator is set to anything but none keeps it, and a disabled column is never filled. agent-review fills flows.reviews.orchestrator of every project with a reviews flow that leaves it unset. It must fill at least one column or reviews flow in some board project.',
    ),
  shortName: spurProject.shape.shortName.describe(
    "The name the operator types as @<shortName> at the start of a new message in the orchestrators channel to start a conversation with this Spur project's live session. Unique across the board, top-level and projects[].spurProjects alike; an entry of the same Spur project under projects[].spurProjects sets the same value or leaves it out.",
  ),
  displayName: spurProject.shape.displayName.describe(
    "The name Slack messages this Spur project's sessions write are posted under. Defaults to the Spur project name. An entry of the same Spur project under projects[].spurProjects sets the same value or leaves it out.",
  ),
  icon: spurProject.shape.icon.describe(
    'The emoji shortcode, such as :owl:, shown on those messages instead of the role icon. An entry of the same Spur project under projects[].spurProjects sets the same value or leaves it out.',
  ),
  sessionSource: spurProject.shape.sessionSource.describe(
    'The adapters.sessionSources name the sessions of this project come from; left out, they come from Spur. An entry of the same Spur project under projects[].spurProjects sets the same value or leaves it out. Not allowed for role operator. Changing it ends the live sessions of the project as vanished.',
  ),
});

type BoardWideEntry = z.output<typeof boardWideEntry>;

/** Checks within top-level `spurProjects`: R1 names, R2 reserved names, R3 shared columns, R6 operators, R8 columns. */
function checkBoardWide(items: readonly BoardWideEntry[], ctx: z.RefinementCtx): void {
  rejectDuplicates(items, 'name', 'spur project name', ctx);
  const bound = new Map<string, string>();
  let operator: string | undefined;
  items.forEach((item, i) => {
    if (item.name === 'none' || item.name === 'operator') {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'name'],
        message: `Spur project name ${JSON.stringify(item.name)} is reserved for columns[].orchestrator`,
      });
    }
    if (item.role === 'operator') {
      if (operator !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'role'],
          message: `Second board-wide operator ${JSON.stringify(item.name)}: ${JSON.stringify(operator)} is already the board-wide operator`,
        });
      }
      operator ??= item.name;
      if (item.columns !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'columns'],
          message: `Board-wide operator ${JSON.stringify(item.name)} takes no columns: remove columns, or bind the column to operator in projects[].columns`,
        });
      }
      return;
    }
    if (item.columns === undefined || item.columns.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'columns'],
        message: `Board-wide orchestrator ${JSON.stringify(item.name)} needs columns: list the columns it executes`,
      });
      return;
    }
    item.columns.forEach((column, j) => {
      if (item.columns?.indexOf(column) !== j) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'columns'],
          message: `Duplicate column: ${JSON.stringify(column)}`,
        });
        return;
      }
      const other = bound.get(column);
      if (other === undefined) bound.set(column, item.name);
      else {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'columns', j],
          message: `Column ${JSON.stringify(column)} is bound board-wide by ${JSON.stringify(other)} and ${JSON.stringify(item.name)}: bind it once`,
        });
      }
    });
  });
}

/** The board config file before the checks across its sections. */
const configObject = z.strictObject({
  projects: z
    .array(projectSchema)
    .min(1)
    .superRefine((items, ctx) => {
      rejectDuplicates(items, 'id', 'project id', ctx);
    })
    .describe(
      'Board projects, at least one. Each reads tasks from one tracker and PRs from its repos. A Spur project can be listed under several board projects with one role in each; one that executes the same columns or operates every board project goes in top-level spurProjects.',
    ),
  spurProjects: z
    .array(boardWideEntry)
    .superRefine(checkBoardWide)
    .default([])
    .describe(
      'Spur projects bound board-wide, each with role orchestrator or operator. A project-level binding wins for its own project. A Spur project here serves every board project it binds, and one of its sessions acts on the turns, inbox, questions and doorbells of each of them and no other.',
    ),
  operator: z
    .strictObject({
      slack: nonEmpty
        .optional()
        .describe(
          'Slack user ID of the operator, such as U0123456789. Required once slack.channels is set. Slack commands, button presses and messages from anyone else are denied. A feed line the operator resolves names this user.',
        ),
    })
    .optional()
    .describe(
      'The operator. Leave it out, with slack.channels, to run without Slack: questions addressed to the operator are then read in board inbox operator and the web inbox. Add operator.slack back before board rollback to a version that requires it.',
    ),
  slack: z
    .strictObject({
      appName: z
        .string()
        .trim()
        .min(1)
        .default(DEFAULT_SLACK_APP_NAME)
        .describe(
          'Slack app and bot display name that board slack manifest writes when --app-name is not given.',
        ),
      command: z
        .string()
        .regex(/^\/[a-z0-9_-]+$/, 'Expected a slash command such as /board')
        .default(DEFAULT_SLACK_COMMAND)
        .describe(
          'Slash command with its leading slash. The board acts only on this command, and board slack manifest writes it when --command is not given. When slack.channels is set and SLACK_APP_CONFIG_TOKEN and slack.appId are present, board doctor compares it with the installed app.',
        ),
      appId: z
        .string()
        .regex(/^A[A-Z0-9]+$/, 'Expected a Slack app ID')
        .optional()
        .describe(
          "Slack app ID, such as A0123456789. When slack.channels is set and SLACK_APP_CONFIG_TOKEN is present, board doctor reads this app's manifest to check the installed slash command against slack.command.",
        ),
      channels: z
        .strictObject({
          orchestrators: nonEmpty
            .optional()
            .describe(
              'Slack channel ID, such as C0123456789, where the board opens a thread for each block addressed to the operator by someone else, except system block threads that slack.systemBlocksInFeed moves to the feed (or to slack.channels.reviews for a reviews-flow task when that key is set). Once either channel is set, the daemon does not start without the other channel and SLACK_BOT_TOKEN, and without SLACK_APP_TOKEN it reads nothing from Slack.',
            ),
          feed: nonEmpty
            .optional()
            .describe(
              'Slack channel ID where the board posts a line for each curator answer, each newly installed version, each revoked token, each `/board tokens` list and each operator item, with the buttons the operator presses. With slack.systemBlocksInFeed it also takes the threads of system blocks, except those of reviews-flow tasks when slack.channels.reviews is set. With flows.reviews.mode on, it also posts a line without buttons for each round report, each ended reviews task and each new commit that moves a reviews task out of approved because a review is due again: to agent-review, or to yours on a task the operator reviews, where no agent round opens. A new request or a round the operator asked for gives no such new-commit line. Operator items about failed Slack posts, transport health and undelivered answers, and those shown as operator blocks, get no feed line. A line whose item clears before it is first sent, such as an expired token request, is dropped. slack.feedLines switches the informational lines off, and slack.feedLines.operatorBlock the line of each block addressed to the operator by someone else while its slack.channels.orchestrators thread is out. slack.channels.reviews, when set, takes the lines of reviews-flow tasks. Set it together with orchestrators.',
            ),
          reviews: nonEmpty
            .optional()
            .describe(
              'Slack channel ID, such as C0123456789, that takes every feed line and feed-line edit of a reviews-flow task instead of slack.channels.feed, such as round reports, ended lines, new-commit lines, curator answers and operator item lines like review-wait, review-unreported, review-missing and review-cancel. Close and Retry on an item line work there as in the feed. Lines without a task and lines of dev-flow tasks stay in the feed, and block threads stay in orchestrators, except system block threads of reviews-flow tasks with slack.systemBlocksInFeed. It applies from the next start to the lines written after it; a line posted earlier is still edited in the channel it was posted to, and unsent lines go back to the feed when the key is removed. Use a separate private channel and invite the bot; it needs feed and orchestrators set too. Remove the key before board rollback to a release without it.',
            ),
        })
        .prefault({}),
      feedLines: z
        .strictObject({
          curatorAnswer: z
            .boolean()
            .default(true)
            .describe('Post the feed line for each curator answer: `B<id> · <asker> asked: ...`.'),
          live: z
            .boolean()
            .default(true)
            .describe(
              'Post the `spur-board is live: ...` feed line for each newly installed version. Off, the board still records the version, so switching it on later does not announce the running one.',
            ),
          reviewReport: z
            .boolean()
            .default(true)
            .describe(
              'Post the `Review (<round>) on <sha>: ...` feed line for each round report on a reviews task.',
            ),
          reviewEnded: z
            .boolean()
            .default(true)
            .describe(
              'Post the `ended: ...` feed line for each reviews task that ends: merged, merged before review, closed, withdrawn or skipped.',
            ),
          reviewNewCommit: z
            .boolean()
            .default(true)
            .describe(
              'Post the `new commit <sha> after approval` feed line when a new commit moves a reviews task out of approved.',
            ),
          operatorBlock: z
            .boolean()
            .default(true)
            .describe(
              "Post the line with Close for each block addressed to the operator by someone else. Off, no such line is queued or edited while the block's slack.channels.orchestrators thread is out; the operator item, board inbox operator and the web UI stay the same, and a thread reply of only `close`, `✅` or `:white_check_mark:` closes the block without an answer. When the thread post fails for good, or the thread is dropped, while the block is open, the line still goes out without the thread link. The line rule applies to blocks raised after the next start; the close reply works from the next start in the thread of every open block addressed to the operator by someone else, one raised earlier included; system blocks (anomaly, cycle limit, course check) keep their own handling. Remove the key before board rollback to a release without it.",
            ),
        })
        .prefault({})
        .describe(
          "Which feed lines the board posts to slack.channels.feed, or to slack.channels.reviews for reviews-flow tasks when it is set; all are posted by default. An informational line (curatorAnswer, live, reviewReport, reviewEnded, reviewNewCommit) set to false is not written to the outbox at all, and nothing else about the task, its history or the web UI changes. operatorBlock is the one operator item line that can be switched off; with it false, a close reply in the block's thread also closes the block, and the line still goes out without the thread link when the thread post fails for good. Other operator item lines, the ones with buttons, and token lines are always posted. Remove the key before board rollback to a release without it.",
        ),
      closingLine: z
        .boolean()
        .default(true)
        .describe(
          "Post the `resolved: <outcome> (<actor>)` line in a block's thread when the board closes the block. Off, the board only adds the ✅ reaction to the thread's first message; this covers every block thread, operator conversations and system blocks included, and the block's history and task output stay the same. A thread first seen after its block closed still gets the line once. Applies to blocks closed after the next start. Remove the key before board rollback to a release without it.",
        ),
      systemBlocksInFeed: z
        .boolean()
        .default(false)
        .describe(
          'Post the thread of each block the board raises itself (anomaly, cycle limit, course check) in slack.channels.feed instead of slack.channels.orchestrators, or in slack.channels.reviews for a reviews-flow task when that key is set: the first message, replies and close. An operator reply in that thread answers the block; a new top-level feed message still starts nothing. Blocks raised by an agent and operator conversations stay in orchestrators, and a thread keeps the channel it was opened in. Applies from the next start. Remove the key before board rollback to a release without it.',
        ),
      defaultAddressee: z
        .string()
        .optional()
        .describe(
          'The shortName, top-level or under projects[].spurProjects, of the Spur project that gets a new orchestrators-channel message which does not start with a known @<shortName>. Without it, such a message goes to the top-level spurProjects operator; without one, when any shortName is set, to the operator of the first board project that lists one; otherwise it gets one reply listing the valid prefixes, or is skipped when no shortName is configured.',
        ),
    })
    .prefault({}),
  thresholds: z
    .strictObject({
      staleMultiplier: z
        .number()
        .min(1)
        .default(3)
        .describe(
          'A source with no complete poll for this many of its poll intervals turns blind stale. board status marks that source, and an operator item whose fact is older than that, as stale.',
        ),
      blockOpenMs: durationMs(
        86_400_000,
        'How long a block may stay open before an item is raised',
      ),
      holdReminderMs: z
        .int()
        .min(0)
        .default(86_400_000)
        .describe(
          'How often the board reminds the operator of each open hold, in milliseconds: one `hold:` item per hold once it has been open this long, raised again at each further multiple while the hold stays open; Close on the item mutes it until the next multiple. 0 turns the reminder off. Remove the key before board rollback to a release without it.',
        ),
    })
    .prefault({}),
  archive: z
    .strictObject({
      doneWeekday: z
        .enum(WEEKDAYS)
        .default('saturday')
        .describe(
          'Weekday whose local midnight, in digest.tz, is the weekly archive slot: tasks done before it are archived then, once their repos have a complete poll since their last change. A slot missed while the daemon was down is applied on the next tick.',
        ),
    })
    .prefault({}),
  digest: z.strictObject({
    tz: z
      .string()
      .refine(isTimeZone, 'Unknown IANA time zone')
      .describe(
        'IANA time zone, such as Europe/Berlin, for the archive.doneWeekday slot and the times shown in resolved feed lines and in operator item, block, feed and command-reply texts.',
      ),
  }),
  commands: z
    .strictObject({
      retentionDays: z
        .int()
        .min(1)
        .default(7)
        .describe(
          "Days the board keeps each caller's mutation --key with its input and result. In that time the same caller and key with the same input returns the stored result, and with a different input the call is refused. A daily job deletes older keys.",
        ),
    })
    .prefault({}),
  operatorAccess: z
    .strictObject({
      unusedAfterDays: z
        .int()
        .min(1)
        .max(3650)
        .default(14)
        .describe(
          'Days an approved token from board token create, an operator access key or an integration token, may go unused before board doctor warns about it.',
        ),
    })
    .prefault({}),
  doorbells: z
    .strictObject({
      firstRetryMs: durationMs(120_000, 'Wait after the first unanswered doorbell'),
      secondRetryMs: durationMs(300_000, 'Wait after the second unanswered doorbell'),
      unansweredAfterMs: durationMs(900_000, 'Wait after the third unanswered doorbell'),
    })
    .superRefine((pauses, ctx) => {
      if (pauses.secondRetryMs <= pauses.firstRetryMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['secondRetryMs'],
          message: 'Second retry pause must exceed the first retry pause',
        });
      }
      if (pauses.unansweredAfterMs <= pauses.secondRetryMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['unansweredAfterMs'],
          message: 'Final unanswered pause must exceed the second retry pause',
        });
      }
    })
    .prefault({}),
  http: z
    .strictObject({
      port: z
        .int()
        .min(0)
        .max(65_535)
        .default(DEFAULT_HTTP_PORT)
        .describe(
          "Local HTTP API port (0 assigns a free port). The default 4777 is above 4310-4399, a margin kept for Spur's server port 4310 and the ports from 4311 upward that its MCP port takes, and avoids Spur's ports 5555 and 8730-8799 and the Linux ephemeral range 32768-60999.",
        ),
    })
    .prefault({}),
  web: z
    .strictObject({
      port: z
        .int()
        .min(0)
        .max(65_535)
        .optional()
        .describe(
          'Optional web listener port (0 assigns a free port); omitted means off. Set together with publicOrigin. Must differ from http.port, including when both are 0.',
        ),
      publicOrigin: z
        .string()
        .optional()
        .describe(
          'Bare public HTTP/HTTPS origin for the web API; HTTP requires loopback. Set together with port. Every {port} is replaced with the listener port, including in hostnames. No trailing slash. The resolved origin must remain valid and HTTP loopback-only after actual-port substitution; the resolver returns no origin for an invalid actual port or resulting origin.',
        ),
      spurUiOrigin: concreteOrigin
        .optional()
        .describe(
          'Optional concrete bare origin for the Spur UI, independently of the web API. HTTP works on any host without voice; no placeholders or trailing slash. Unset or unreachable UI only warns in doctor and never blocks updates.',
        ),
    })
    .prefault({}),
  integrations: z
    .strictObject({
      port: z
        .int()
        .min(0)
        .max(65_535)
        .optional()
        .describe(
          'Optional port of the read-only listener for integration tokens (0 assigns a free port); omitted means off. A port other than 0 must differ from http.port and web.port.',
        ),
      bind: z
        .string()
        .refine((value) => ipAddress.safeParse(value).success, {
          error: 'Expected an IPv4 or IPv6 address, such as 127.0.0.1 or ::1, without brackets',
        })
        .default('127.0.0.1')
        .describe(
          'IP address the integration listener binds, such as a private or tailnet address; never a hostname. It serves plain HTTP there. A failed bind is retried every 10 s, never on another address. The agent API and the web listener stay on 127.0.0.1.',
        ),
      hosts: z
        .array(
          z
            .string()
            .refine((value) => hostName.safeParse(value).success, {
              error: 'Expected a host name without a scheme, port or path',
            })
            .describe(
              'A host name integrations call the listener by, in canonical lower-case form without a port.',
            ),
        )
        .optional()
        .describe(
          'Optional extra Host names the integration listener accepts, each with its bound port; the bind address itself is always accepted.',
        ),
      limits: z
        .strictObject({
          connections: z
            .int()
            .min(1)
            .max(1024)
            .default(16)
            .describe(
              'Open connections the integration listener holds; the next gets 429 rate_limited with Retry-After: 1.',
            ),
          headersTimeoutMs: z
            .int()
            .min(100)
            .max(600_000)
            .default(10_000)
            .describe(
              'Time in milliseconds a connection may take to send its request headers before it gets 408; at most requestTimeoutMs.',
            ),
          requestTimeoutMs: z
            .int()
            .min(100)
            .max(600_000)
            .default(30_000)
            .describe(
              'Time in milliseconds a request may take to arrive (else 408) and its operation to answer (else 500 unexpected); a connection idle that long is closed.',
            ),
          bodyBytes: z
            .int()
            .min(1024)
            .max(1_048_576)
            .default(16_384)
            .describe('Largest request body in bytes; a larger one gets 400 usage.'),
          integrationRequestsPerMinute: z
            .int()
            .min(1)
            .max(100_000)
            .default(60)
            .describe(
              'Requests one integration token may make per minute; the next gets 429 rate_limited with Retry-After.',
            ),
          integrationConcurrent: z
            .int()
            .min(1)
            .max(64)
            .default(2)
            .describe(
              'Requests of one integration token answered at once; the next gets 429 rate_limited with Retry-After: 1.',
            ),
          sourceRequestsPerMinute: z
            .int()
            .min(1)
            .max(100_000)
            .default(60)
            .describe(
              'Refused bearers one source address may send per minute before it gets 429 rate_limited; requests with an accepted token do not count.',
            ),
        })
        .prefault({})
        .describe('Limits of the integration listener.'),
    })
    .prefault({}),
  remoteAgents: z
    .strictObject({
      port: z
        .int()
        .min(0)
        .max(65_535)
        .optional()
        .describe(
          'Optional port of the listener for agents on another machine (0 assigns a free port); omitted means off. It accepts only the sbra_ credentials of session providers that have SESSION_SOURCE_AGENT_SECRET_<NAME>. A port other than 0 must differ from http.port, web.port and integrations.port.',
        ),
      bind: z
        .string()
        .refine((value) => ipAddress.safeParse(value).success, {
          error: 'Expected an IPv4 or IPv6 address, such as 127.0.0.1 or ::1, without brackets',
        })
        .default('127.0.0.1')
        .describe(
          'IP address the remote agents listener binds, such as 127.0.0.1 behind a tunnel or a private address; never a hostname. It serves plain HTTP there. A failed bind is retried every 10 s, never on another address.',
        ),
      hosts: z
        .array(
          z
            .string()
            .refine((value) => hostName.safeParse(value).success, {
              error: 'Expected a host name without a scheme, port or path',
            })
            .describe(
              'A host name remote agents call the listener by, in canonical lower-case form without a port.',
            ),
        )
        .optional()
        .describe(
          'Optional extra Host names the remote agents listener accepts, each with its bound port; the bind address itself is always accepted. A forward to another port never matches.',
        ),
      limits: z
        .strictObject({
          connections: z
            .int()
            .min(1)
            .max(1024)
            .default(64)
            .describe(
              'Open connections the remote agents listener holds, for all sessions together; the next gets 429 rate_limited with Retry-After: 1.',
            ),
          headersTimeoutMs: z
            .int()
            .min(100)
            .max(600_000)
            .default(10_000)
            .describe(
              'Time in milliseconds a connection may take to send its request headers before it gets 408; at most requestTimeoutMs.',
            ),
          requestTimeoutMs: z
            .int()
            .min(100)
            .max(600_000)
            .default(30_000)
            .describe(
              'Time in milliseconds a request may take to arrive, else 408. It never bounds the answer: a started operation is never cut.',
            ),
          bodyBytes: z
            .int()
            .min(1024)
            .max(1_048_576)
            .default(1_048_576)
            .describe('Largest request body in bytes; a larger one gets 400 usage.'),
          sessionRequestsPerMinute: z
            .int()
            .min(1)
            .max(100_000)
            .default(120)
            .describe(
              'Requests one session may make per minute; the next gets 429 rate_limited with Retry-After.',
            ),
          sessionConcurrent: z
            .int()
            .min(1)
            .max(64)
            .default(4)
            .describe(
              'Requests of one session answered at once; the next gets 429 rate_limited with Retry-After: 1.',
            ),
          addressRefusalsPerMinute: z
            .int()
            .min(1)
            .max(100_000)
            .default(60)
            .describe(
              'Refused credentials one client address may send per minute before it gets 429 rate_limited; requests with an accepted credential do not count.',
            ),
        })
        .prefault({})
        .describe('Limits of the remote agents listener.'),
    })
    .prefault({}),
  stand: z
    .strictObject({
      portRange: z
        .strictObject({
          min: z
            .int()
            .min(1024)
            .max(65_535)
            .default(DEFAULT_STAND_PORT_RANGE.min)
            .describe('Inclusive first stand port; defaults to 4780 when a range is supplied.'),
          max: z
            .int()
            .min(1024)
            .max(65_535)
            .default(DEFAULT_STAND_PORT_RANGE.max)
            .describe('Inclusive last stand port; defaults to 4799 when a range is supplied.'),
        })
        .optional()
        .describe(
          'Optional stand port range, effectively 4780..4799 when omitted. An explicit range (including {}) must exclude http.port, web.port, integrations.port and remoteAgents.port; an omitted range preserves legacy configs, and doctor warns when it overlaps http.port or web.port. pnpm stand takes its web port, and an explicit API port, from this range and refuses http.port and web.port.',
        ),
    })
    .prefault({}),
  adapters: z
    .strictObject({
      spur: spurAdapterSection,
      sessionSources: sessionSourcesSection,
      github: adapterSection(60_000),
      githubIssues: adapterSection(120_000),
      jira: adapterSection(120_000),
    })
    .prefault({}),
  sources: z
    .strictObject({
      authRetryMs: durationMs(900_000, 'Wait before polling a source again after an auth error'),
      goneAfterPolls: z
        .int()
        .min(1)
        .default(3)
        .describe('Complete polls an entity must be missing from before it counts as gone.'),
    })
    .prefault({}),
  github: z
    .strictObject({
      reserveRemaining: z
        .int()
        .min(0)
        .default(1000)
        .describe('GitHub API requests to leave unused in each quota window.'),
    })
    .prefault({}),
  health: z
    .strictObject({
      turnStallAfterMs: durationMs(
        600_000,
        'How long an unhealthy open-turn executor waits before a curator or operator block',
      ),
      errorAfterMs: durationMs(90_000, 'How long a session stays in error before it is flagged'),
      needsInputAfterMs: durationMs(
        120_000,
        'How long a session waits for input before it is flagged',
      ),
      idleInDevAfterMs: durationMs(
        1_800_000,
        'How long a worker session without an open PR, or the executor of a taken turn, waits at its prompt before it is flagged; an orchestrator turn uses its column quietTurnAfterMs when set',
      ),
      flipSmoothingMs: durationMs(
        30_000,
        'How long a new session health value must hold before it is reported',
      ),
      hostLoad: z
        .strictObject({
          sessions: z
            .int()
            .min(1)
            .default(3)
            .describe('Sessions entering error within the window that start an episode.'),
          windowMs: durationMs(
            60_000,
            'Window in which that many sessions entering error start a host-load episode',
          ),
          maxEpisodeMs: durationMs(
            300_000,
            'Longest a host-load episode lasts before error flags resume',
          ),
        })
        .prefault({}),
      turnWait: z
        .strictObject({
          maxWaits: z
            .int()
            .min(1)
            .default(8)
            .describe('Waits a turn may start, counted over its whole life.'),
          maxTotalMs: durationMs(7_200_000, 'Total time the waits of one turn may last'),
        })
        .prefault({}),
    })
    .prefault({}),
});

type ConfigObject = z.output<typeof configObject>;
type ProjectConfig = ConfigObject['projects'][number];
type SpurProjectConfig = ProjectConfig['spurProjects'][number];

/** The project's copy of a top-level entry: its role and Slack identity, without `columns`. */
function boardWideCopy(entry: BoardWideEntry): SpurProjectConfig {
  return {
    name: entry.name,
    role: entry.role,
    ...(entry.shortName === undefined ? {} : { shortName: entry.shortName }),
    ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
    ...(entry.icon === undefined ? {} : { icon: entry.icon }),
    ...(entry.sessionSource === undefined ? {} : { sessionSource: entry.sessionSource }),
  };
}

/** Whether a board-wide orchestrator takes this column: listed, enabled and left at none. */
function fills(entry: BoardWideEntry, column: ProjectConfig['columns'][number]): boolean {
  return (
    column.enabled && column.orchestrator === 'none' && entry.columns?.includes(column.id) === true
  );
}

/** Whether a board-wide orchestrator takes the project's reviews flow: listed and left unset. */
function fillsReviews(entry: BoardWideEntry, flows: ProjectConfig['flows']): boolean {
  const reviews = flows?.reviews;
  return (
    reviews !== undefined &&
    reviews.orchestrator === undefined &&
    entry.columns?.includes(BOARD_WIDE_REVIEWS_COLUMN) === true
  );
}

/**
 * One board project with the top-level entries applied: an orchestrator fills each listed
 * enabled column left at none and an unset reviews flow orchestrator, an operator joins a
 * project that lists neither its own operator nor the operator's name in another role. Each
 * entry that binds the project is appended once to its `spurProjects`.
 */
function expandProject(project: ProjectConfig, entries: readonly BoardWideEntry[]): ProjectConfig {
  let columns = project.columns;
  let flows = project.flows;
  const added: SpurProjectConfig[] = [];
  for (const entry of entries) {
    if (entry.role === 'operator') {
      if (
        !project.spurProjects.some((spur) => spur.role === 'operator' || spur.name === entry.name)
      )
        added.push(boardWideCopy(entry));
      continue;
    }
    const reviews = fillsReviews(entry, flows) ? flows?.reviews : undefined;
    if (!columns.some((column) => fills(entry, column)) && reviews === undefined) continue;
    columns = columns.map((column) =>
      fills(entry, column) ? { ...column, orchestrator: entry.name } : column,
    );
    if (reviews !== undefined)
      flows = { ...flows, reviews: { ...reviews, orchestrator: entry.name } };
    added.push(boardWideCopy(entry));
  }
  if (added.length === 0) return project;
  return {
    ...project,
    columns,
    ...(flows === undefined ? {} : { flows }),
    spurProjects: [...project.spurProjects, ...added],
  };
}

function expandBoardWide(config: ConfigObject): ConfigObject {
  if (config.spurProjects.length === 0) return config;
  return {
    ...config,
    projects: config.projects.map((project) => expandProject(project, config.spurProjects)),
  };
}

/** The Slack identity fields every entry of one Spur project shares. */
const IDENTITY_FIELDS = ['shortName', 'displayName', 'icon', 'sessionSource'] as const;

/**
 * Every entry of one Spur project, top-level and under each board project alike, sets the same
 * shortName, displayName, icon and sessionSource or leaves it out (`checkSpurProjectIdentities`); fill the
 * values another entry of the name sets into each entry that leaves them out.
 */
function fillSpurProjectIdentities(config: ConfigObject): ConfigObject {
  type Identity = Pick<SpurProjectConfig, 'name' | (typeof IDENTITY_FIELDS)[number]>;
  const all: Identity[] = [
    ...config.projects.flatMap((project) => project.spurProjects),
    ...config.spurProjects,
  ];
  const known = new Map<string, Map<(typeof IDENTITY_FIELDS)[number], string>>();
  for (const spur of all) {
    const values = known.get(spur.name) ?? new Map<(typeof IDENTITY_FIELDS)[number], string>();
    for (const field of IDENTITY_FIELDS) {
      const value = spur[field];
      if (value !== undefined && !values.has(field)) values.set(field, value);
    }
    known.set(spur.name, values);
  }
  const fill = <T extends Identity>(spur: T): T => {
    let filled = spur;
    for (const [field, value] of known.get(spur.name) ?? []) {
      if (spur[field] === undefined) filled = { ...filled, [field]: value };
    }
    return filled;
  };
  return {
    ...config,
    projects: config.projects.map((project) => {
      const spurProjects = project.spurProjects.map(fill);
      return spurProjects.every((spur, j) => spur === project.spurProjects[j])
        ? project
        : { ...project, spurProjects };
    }),
    spurProjects: config.spurProjects.map(fill),
  };
}

/**
 * One Spur project has one Slack identity across the board: a shortName names one Spur project,
 * and entries of the same Spur project set the same shortName, displayName, icon and
 * sessionSource or leave it out. Walks board projects in config order, then top-level entries; each issue is on the later
 * entry.
 */
function checkSpurProjectIdentities(config: ConfigObject, ctx: z.RefinementCtx): void {
  const entries = [
    ...config.projects.flatMap((project, i) =>
      project.spurProjects.map((spur, j) => ({
        spur,
        path: ['projects', i, 'spurProjects', j],
        label: `projects[${project.id}].spurProjects[${String(j)}]`,
      })),
    ),
    ...config.spurProjects.map((spur, i) => ({
      spur,
      path: ['spurProjects', i],
      label: `spurProjects[${String(i)}]`,
    })),
  ];
  const shortNames = new Map<string, string>();
  const first = new Map<string, { value: string; label: string }>();
  for (const { spur, path, label } of entries) {
    const { shortName } = spur;
    if (shortName !== undefined) {
      const owner = shortNames.get(shortName);
      if (owner !== undefined && owner !== spur.name) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'shortName'],
          message: `Duplicate short name: ${JSON.stringify(shortName)}`,
        });
      }
      if (owner === undefined) shortNames.set(shortName, spur.name);
    }
    for (const field of IDENTITY_FIELDS) {
      const value = spur[field];
      if (value === undefined) continue;
      const key = `${spur.name}\0${field}`;
      const earlier = first.get(key);
      if (earlier === undefined) {
        first.set(key, { value, label });
        continue;
      }
      if (earlier.value === value) continue;
      ctx.addIssue({
        code: 'custom',
        path: [...path, field],
        message: `Spur project ${JSON.stringify(spur.name)} sets ${field} ${JSON.stringify(earlier.value)} in ${earlier.label} and ${JSON.stringify(value)} in ${label}: set the same value or leave it out of one`,
      });
    }
  }
}

/**
 * Every `sessionSource` names an `adapters.sessionSources` entry, and no operator entry takes
 * its sessions from one: set on itself or on another entry of the same Spur project.
 */
function checkSessionSources(config: ConfigObject, ctx: z.RefinementCtx): void {
  const names = new Set(config.adapters.sessionSources.map((source) => source.name));
  const entries = [
    ...config.projects.flatMap((project, i) =>
      project.spurProjects.map((spur, j) => ({ spur, path: ['projects', i, 'spurProjects', j] })),
    ),
    ...config.spurProjects.map((spur, i) => ({ spur, path: ['spurProjects', i] })),
  ];
  const effective = new Map<string, string>();
  for (const { spur } of entries) {
    if (spur.sessionSource !== undefined && !effective.has(spur.name))
      effective.set(spur.name, spur.sessionSource);
  }
  for (const { spur, path } of entries) {
    if (spur.sessionSource !== undefined && !names.has(spur.sessionSource)) {
      ctx.addIssue({
        code: 'custom',
        path: [...path, 'sessionSource'],
        message: `Unknown session source ${JSON.stringify(spur.sessionSource)}: add it to adapters.sessionSources or leave sessionSource out for Spur`,
      });
    }
    const source = effective.get(spur.name);
    if (spur.role === 'operator' && source !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [...path, spur.sessionSource === undefined ? 'role' : 'sessionSource'],
        message: `Operator ${JSON.stringify(spur.name)} cannot take its sessions from session source ${JSON.stringify(source)}: an operator's sessions come from Spur`,
      });
    }
  }
}

/** Checks between top-level `spurProjects` and the board projects: R4, R5, R7 and R9. */
function checkBoardWideAgainstProjects(config: ConfigObject, ctx: z.RefinementCtx): void {
  const entries = config.spurProjects;
  if (entries.length === 0) return;
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  config.projects.forEach((project, i) => {
    project.spurProjects.forEach((spur, j) => {
      const entry = byName.get(spur.name);
      // A board-wide operator may hold another role in one project; it then is no operator there.
      if (entry === undefined || (entry.role === 'operator' && spur.role !== 'operator')) return;
      ctx.addIssue({
        code: 'custom',
        path: ['projects', i, 'spurProjects', j, 'name'],
        message: `Spur project ${JSON.stringify(spur.name)} is bound board-wide in spurProjects and listed under projects[${project.id}].spurProjects as ${spur.role}: remove one; a board-wide Spur project serves every board project it binds`,
      });
    });
  });
  entries.forEach((entry, i) => {
    const name = JSON.stringify(entry.name);
    if (entry.role === 'orchestrator') {
      const executes = (project: ProjectConfig) =>
        project.columns.some((c) => fills(entry, c)) || fillsReviews(entry, project.flows);
      if (!config.projects.some(executes)) {
        ctx.addIssue({
          code: 'custom',
          path: ['spurProjects', i, 'columns'],
          message: `Board-wide orchestrator ${name} executes no column: in every board project each listed column is missing, disabled or bound to another orchestrator`,
        });
      }
    } else if (
      config.projects.every((project) =>
        project.spurProjects.some((spur) => spur.role === 'operator' || spur.name === entry.name),
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['spurProjects', i, 'name'],
        message: `Board-wide operator ${name} serves no board project: every board project lists its own operator or lists ${name} in another role`,
      });
    }
  });
}

/** Whether a column, before board-wide expansion, is enabled and taken by a named Spur project. */
function namedOrchestratorColumn(
  config: ConfigObject,
  column: ProjectConfig['columns'][number],
): boolean {
  if (!column.enabled || column.orchestrator === 'operator') return false;
  if (column.orchestrator !== 'none') return true;
  return config.spurProjects.some((entry) => entry.role !== 'operator' && fills(entry, column));
}

/**
 * `quietTurnAfterMs` and `noRecipientAfterMs` only on enabled named-orchestrator columns;
 * `noRecipientAfterMs` also on a column that sets `notify`.
 */
function checkTurnTimings(config: ConfigObject, ctx: z.RefinementCtx): void {
  config.projects.forEach((project, i) => {
    const allowed = project.columns
      .filter((column) => namedOrchestratorColumn(config, column))
      .map((column) => column.id);
    project.columns.forEach((column, j) => {
      if (namedOrchestratorColumn(config, column)) return;
      for (const key of TURN_TIMING_KEYS) {
        if (column[key] === undefined) continue;
        // A column notice waits for a recipient like a turn ring does.
        if (key === 'noRecipientAfterMs' && column.notify !== undefined) continue;
        ctx.addIssue({
          code: 'custom',
          path: ['projects', i, 'columns', j, key],
          message: `${key} is allowed only on an enabled column with a named orchestrator: ${
            allowed.length === 0
              ? `project ${project.id} has none`
              : `in project ${project.id} use one of ${allowed.join(', ')}`
          }`,
        });
      }
    });
  });
}

/**
 * The board config file. Every object rejects unknown keys; no key holds a secret. The parsed
 * value has top-level `spurProjects` applied to every board project's columns and
 * `spurProjects` (`expandBoardWide`), so readers of `projects[]` see the effective bindings, and
 * each Spur project entry carries the shortName, displayName and icon another entry of the same
 * name sets (`fillSpurProjectIdentities`).
 */
export const configSchema = configObject
  .superRefine(checkSpurProjectIdentities)
  .superRefine(checkSessionSources)
  .superRefine(checkBoardWideAgainstProjects)
  .superRefine(checkTurnTimings)
  .superRefine((config, ctx) => {
    const { web } = config;
    if (web.publicOrigin !== undefined && !validOrigin(web.publicOrigin, web.port)) {
      ctx.addIssue({ code: 'custom', path: ['web', 'publicOrigin'], message: originError });
    }
    if ((web.port === undefined) !== (web.publicOrigin === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['web', web.port === undefined ? 'port' : 'publicOrigin'],
        message: 'Set web.port and web.publicOrigin together',
      });
    }
    if (web.port !== undefined && web.port === config.http.port) {
      ctx.addIssue({
        code: 'custom',
        path: ['web', 'port'],
        message: 'Web port must differ from http.port',
      });
    }
    // Port 0 assigns a free port, so it never clashes.
    const integrationsPort = config.integrations.port;
    if (integrationsPort !== undefined && integrationsPort !== 0) {
      for (const [field, port] of [
        ['http', config.http.port],
        ['web', web.port],
      ] as const) {
        if (port !== integrationsPort) continue;
        ctx.addIssue({
          code: 'custom',
          path: ['integrations', 'port'],
          message: `Integrations port must differ from ${field}.port`,
        });
      }
    }
    config.integrations.hosts?.forEach((host, index) => {
      if (canonicalHost(host) === host.toLowerCase()) return;
      ctx.addIssue({
        code: 'custom',
        path: ['integrations', 'hosts', index],
        message: 'Write the host in canonical form, e.g. 127.0.0.2 for an IPv4 address',
      });
    });
    const limits = config.integrations.limits;
    if (limits.headersTimeoutMs > limits.requestTimeoutMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['integrations', 'limits', 'headersTimeoutMs'],
        message: 'headersTimeoutMs must be at most requestTimeoutMs',
      });
    }
    const remote = config.remoteAgents;
    const remotePort = remote.port;
    if (remotePort !== undefined && remotePort !== 0) {
      for (const [field, port] of [
        ['http', config.http.port],
        ['web', web.port],
        ['integrations', integrationsPort],
      ] as const) {
        if (port !== remotePort) continue;
        ctx.addIssue({
          code: 'custom',
          path: ['remoteAgents', 'port'],
          message: `Remote agents port must differ from ${field}.port`,
        });
      }
    }
    remote.hosts?.forEach((host, index) => {
      if (canonicalHost(host) === host.toLowerCase()) return;
      ctx.addIssue({
        code: 'custom',
        path: ['remoteAgents', 'hosts', index],
        message: 'Write the host in canonical form, e.g. 127.0.0.2 for an IPv4 address',
      });
    });
    if (remote.limits.headersTimeoutMs > remote.limits.requestTimeoutMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['remoteAgents', 'limits', 'headersTimeoutMs'],
        message: 'headersTimeoutMs must be at most requestTimeoutMs',
      });
    }
    const range = config.stand.portRange;
    if (range !== undefined) {
      if (range.min > range.max) {
        ctx.addIssue({
          code: 'custom',
          path: ['stand', 'portRange', 'max'],
          message: 'Range maximum must be at least its minimum',
        });
      }
      for (const [field, port] of [
        ['http', config.http.port],
        ['web', web.port],
        ['integrations', integrationsPort],
        ['remoteAgents', remotePort],
      ] as const) {
        if (port !== undefined && port >= range.min && port <= range.max) {
          ctx.addIssue({
            code: 'custom',
            path: ['stand', 'portRange'],
            message: `Stand port range includes ${field}.port ${String(port)}`,
          });
        }
      }
    }
    if (slackConfigured(config) && config.operator?.slack === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['operator', 'slack'],
        message: "Set operator.slack, the operator's Slack user ID, when slack.channels is set",
      });
    }
    const addressee = config.slack.defaultAddressee;
    if (addressee === undefined) return;
    const known =
      config.spurProjects.some(({ shortName }) => shortName === addressee) ||
      config.projects.some((project) =>
        project.spurProjects.some(({ shortName }) => shortName === addressee),
      );
    if (!known) {
      ctx.addIssue({
        code: 'custom',
        path: ['slack', 'defaultAddressee'],
        message: `Unknown short name ${JSON.stringify(addressee)}: set it as spurProjects[].shortName or projects[].spurProjects[].shortName first`,
      });
    }
  })
  .overwrite((config) => expandBoardWide(fillSpurProjectIdentities(config)));

export type Config = z.output<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

/**
 * Resolve validated web settings without mutation or I/O. Returns undefined when off, or when
 * the effective port is not an integer in 0..65535 or its substituted origin violates the
 * config origin policy. Invalid overrides never expose a URL parser error or unsafe origin.
 */
export function resolveWebOrigin(web: Config['web'], actualPort?: number): string | undefined {
  if (web.port === undefined || web.publicOrigin === undefined) return undefined;
  const port = actualPort ?? web.port;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return undefined;
  if (!validOrigin(web.publicOrigin, port)) return undefined;
  return new URL(web.publicOrigin.replaceAll('{port}', String(port))).origin;
}

/** The top-level `spurProjects` entry named `name`: a Spur project bound board-wide. */
export function boardWideSpurProject(
  config: Config,
  name: string,
): Config['spurProjects'][number] | undefined {
  return config.spurProjects.find((entry) => entry.name === name);
}

/** The turn timings of a column a named Spur project orchestrates. */
export interface ColumnTurnTimings {
  /** The Spur project that takes the column's turns. */
  readonly orchestrator: string;
  readonly quietTurnAfterMs: number;
  readonly noRecipientAfterMs: number;
}

/**
 * The orchestrator binding of a project column, as a turn's executor is looked up: a dev
 * column's `orchestrator`, the reviews flow's for `agent-review`; `none` when the project, the
 * column or the binding is missing.
 */
export function columnOrchestrator(config: Config, projectId: string, column: string): string {
  const project = config.projects.find((candidate) => candidate.id === projectId);
  if (column === BOARD_WIDE_REVIEWS_COLUMN) return project?.flows?.reviews?.orchestrator ?? 'none';
  return project?.columns.find((candidate) => candidate.id === column)?.orchestrator ?? 'none';
}

/**
 * The effective turn timings of a project column, defaults applied; null when the column is
 * missing, disabled or not taken by a named Spur project. `agent-review` answers from the
 * reviews flow's orchestrator with the default timings.
 */
export function columnTurnTimings(
  config: Config,
  projectId: string,
  column: string,
): ColumnTurnTimings | null {
  const project = config.projects.find((candidate) => candidate.id === projectId);
  if (column === BOARD_WIDE_REVIEWS_COLUMN) {
    const orchestrator = project?.flows?.reviews?.orchestrator;
    return orchestrator === undefined
      ? null
      : {
          orchestrator,
          quietTurnAfterMs: config.health.idleInDevAfterMs,
          noRecipientAfterMs: DEFAULT_NO_RECIPIENT_AFTER_MS,
        };
  }
  const entry = project?.columns.find((candidate) => candidate.id === column);
  if (
    entry === undefined ||
    !entry.enabled ||
    entry.orchestrator === 'none' ||
    entry.orchestrator === 'operator'
  )
    return null;
  return {
    orchestrator: entry.orchestrator,
    quietTurnAfterMs: entry.quietTurnAfterMs ?? config.health.idleInDevAfterMs,
    noRecipientAfterMs: entry.noRecipientAfterMs ?? DEFAULT_NO_RECIPIENT_AFTER_MS,
  };
}

/** Who a project column's notice goes to (`projects[].columns[].notify`). */
export interface ColumnNotice {
  /** The Spur project rung. */
  readonly recipient: string;
  /** Its role in the board project, which the notice is addressed to. */
  readonly role: 'curator' | 'orchestrator';
  readonly noRecipientAfterMs: number;
}

/**
 * The notice setting of a project column, defaults applied; null when the project or column is
 * missing, the column is disabled or sets no `notify`. The dispatcher mode is the caller's check.
 */
export function columnNotice(
  config: Pick<Config, 'projects'>,
  projectId: string,
  column: string,
): ColumnNotice | null {
  const project = config.projects.find((candidate) => candidate.id === projectId);
  const entry = project?.columns.find((candidate) => candidate.id === column);
  if (entry?.enabled !== true || entry.notify === undefined) return null;
  const recipient = entry.notify;
  const role = project?.spurProjects.find((spur) => spur.name === recipient)?.role;
  if (role !== 'curator' && role !== 'orchestrator') return null;
  return {
    recipient,
    role,
    noRecipientAfterMs: entry.noRecipientAfterMs ?? DEFAULT_NO_RECIPIENT_AFTER_MS,
  };
}

/** The Spur project a new orchestrators-channel message without a known prefix goes to. */
export interface DefaultAddressee {
  readonly spurProject: string;
  readonly source: AddresseeSource;
}

/**
 * `slack.defaultAddressee`; else the board-wide operator; else, once any shortName is set, the
 * operator of the first board project that lists one; else null.
 */
export function defaultAddressee(config: Config): DefaultAddressee | null {
  const projectSpurs = config.projects.flatMap((project) => project.spurProjects);
  const named = config.slack.defaultAddressee;
  if (named !== undefined) {
    const spur = [...config.spurProjects, ...projectSpurs].find(
      ({ shortName }) => shortName === named,
    );
    if (spur !== undefined) return { spurProject: spur.name, source: 'config' };
  }
  const boardWide = config.spurProjects.find((entry) => entry.role === 'operator');
  if (boardWide !== undefined) return { spurProject: boardWide.name, source: 'board-wide' };
  const shortNames = [...config.spurProjects, ...projectSpurs].some(
    ({ shortName }) => shortName !== undefined,
  );
  if (!shortNames) return null;
  const operator = projectSpurs.find((spur) => spur.role === 'operator');
  return operator === undefined ? null : { spurProject: operator.name, source: 'project' };
}

export interface ColumnBinding {
  readonly project: string;
  readonly column: ColumnId;
  readonly orchestrator: string;
  readonly source: ColumnBindingSource;
}

export interface OperatorBinding {
  readonly project: string;
  readonly operator: string;
  readonly source: OperatorBindingSource;
}

export interface CuratorBinding {
  readonly project: string;
  readonly curator: string;
}

export interface ConfigBindings {
  readonly columns: ColumnBinding[];
  readonly operators: OperatorBinding[];
  readonly curators: CuratorBinding[];
  readonly defaultAddressee: DefaultAddressee | null;
}

/**
 * The effective column orchestrators, operators and curators of `projects`, in config order, and
 * the default Slack addressee. Columns that are disabled or left at none have no row; a project
 * operator acts only in the project that lists it (`isOperator`).
 */
export function configBindings(config: Config, projects: ReadonlySet<string>): ConfigBindings {
  // A board-wide operator may be listed under a project in another role, so the source of a
  // binding follows the role it holds there: a column is board-wide only for a board-wide
  // orchestrator, an operator only for the board-wide operator.
  const source = (name: string, role: 'orchestrator' | 'operator') =>
    boardWideSpurProject(config, name)?.role === role ? 'board-wide' : 'project';
  const operatorsOf = (project: Config['projects'][number]) =>
    project.spurProjects.filter((spur) => spur.role === 'operator');
  const served = config.projects.filter((project) => projects.has(project.id));
  return {
    columns: served.flatMap((project) =>
      project.columns
        .filter((column) => column.enabled && column.orchestrator !== 'none')
        .map((column) => ({
          project: project.id,
          column: column.id,
          orchestrator: column.orchestrator,
          source: source(column.orchestrator, 'orchestrator'),
        })),
    ),
    operators: served.flatMap((project) =>
      operatorsOf(project).map((spur): OperatorBinding => ({
        project: project.id,
        operator: spur.name,
        source: source(spur.name, 'operator'),
      })),
    ),
    curators: served.flatMap((project) =>
      project.spurProjects
        .filter((spur) => spur.role === 'curator')
        .map((spur): CuratorBinding => ({ project: project.id, curator: spur.name })),
    ),
    defaultAddressee: defaultAddressee(config),
  };
}

/** Recognized names in the private secrets.env file; values never belong in config.yaml. */
export const SECRET_ENV_KEYS = [
  {
    name: 'GITHUB_TOKEN',
    requiredWhen: 'always',
    purpose:
      'Read GitHub repositories and check runs; also read:project when a ready-for-dev column mirrors a GitHub Project.',
  },
  { name: 'JIRA_EMAIL', requiredWhen: 'jira', purpose: 'Jira account email.' },
  { name: 'JIRA_API_TOKEN', requiredWhen: 'jira', purpose: 'Jira API token.' },
  { name: 'SLACK_BOT_TOKEN', requiredWhen: 'slack', purpose: 'Slack bot Web API token.' },
  { name: 'SLACK_APP_TOKEN', requiredWhen: 'slack', purpose: 'Slack app-level Socket Mode token.' },
  {
    name: 'SLACK_APP_CONFIG_TOKEN',
    requiredWhen: 'optional',
    purpose: 'Verify the installed slash command through the Slack app manifest API.',
  },
  {
    name: 'SLACK_API_URL',
    requiredWhen: 'optional',
    purpose:
      'Override the Slack API URL for local testing. https:, or http: only on a loopback host.',
  },
  {
    name: 'SESSION_SOURCE_TOKEN_<NAME>',
    requiredWhen: 'sessionSources',
    purpose:
      'Bearer token for each adapters.sessionSources entry with auth: token, the default. <NAME> is the source name in upper case with - as _, so source my-remote reads SESSION_SOURCE_TOKEN_MY_REMOTE. At least 32 characters with no whitespace; without it the source is blind with reason config.',
  },
  {
    name: 'SESSION_SOURCE_AGENT_SECRET_<NAME>',
    requiredWhen: 'optional',
    purpose:
      'HMAC key the remote agents listener checks the sbra_ credentials of the sessions of adapters.sessionSources entry <NAME> with, named as SESSION_SOURCE_TOKEN_<NAME>. At least 32 characters with no whitespace, and not equal to SESSION_SOURCE_TOKEN_<NAME>; without a usable one that source has no remote agents.',
  },
] as const;

/**
 * Whether Slack is on: any slack channel is set. Without one the daemon builds no Slack
 * gateway and the board writes no Slack messages.
 */
export function slackConfigured(config: Pick<Config, 'slack'>): boolean {
  const { feed, orchestrators, reviews } = config.slack.channels;
  return Boolean(feed || orchestrators || reviews);
}

/**
 * Whether reviews-flow feed lines get their own `reviews` space: `slack.channels.reviews` is
 * set. Without it they go to the feed.
 */
export function reviewsSpaceConfigured(config: Pick<Config, 'slack'>): boolean {
  return config.slack.channels.reviews !== undefined;
}

export function requiredSecretKeys(config: Config): string[] {
  const jira = config.projects.some((project) => project.tracker.type === 'jira');
  const slack = slackConfigured(config);
  return SECRET_ENV_KEYS.filter(
    ({ requiredWhen }) =>
      requiredWhen === 'always' ||
      (requiredWhen === 'jira' && jira) ||
      (requiredWhen === 'slack' && slack),
  ).map(({ name }) => name);
}

/** The JSON Schema committed as `packages/contracts/config.schema.json`. */
export function configJsonSchema() {
  return z.toJSONSchema(configSchema, { io: 'input' });
}
