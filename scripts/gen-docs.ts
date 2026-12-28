import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import {
  ERRORS,
  EXIT_CODES,
  OPERATIONS,
  SECRET_ENV_KEYS,
  WAITS_FOR_KINDS,
  configJsonSchema,
  type WaitsForKind,
} from '../packages/contracts/src/index.ts';
import { createProgram, exampleCommand } from '../packages/cli/src/cli.ts';

const cliTarget = fileURLToPath(new URL('../docs/cli.md', import.meta.url));
const configTarget = fileURLToPath(new URL('../docs/configuration.md', import.meta.url));
const binarySource = readFileSync(new URL('../packages/cli/src/bin.mjs', import.meta.url), 'utf8');
/** The example config of `## Example: green checks at External Review`, validated by its tests. */
export const checksGateExample = readFileSync(
  new URL('../packages/contracts/test/fixtures/checks-gate-project.yaml', import.meta.url),
  'utf8',
);
/** The example config of `## Example: follow the GitHub review rule at External Review`. */
export const approvalRuleExample = readFileSync(
  new URL('../packages/contracts/test/fixtures/approval-rule-project.yaml', import.meta.url),
  'utf8',
);
/** The example config of `## Example: mirror a GitHub Project status to Ready for Dev`. */
export const readyMirrorExample = readFileSync(
  new URL('../packages/contracts/test/fixtures/ready-mirror-project.yaml', import.meta.url),
  'utf8',
);
/** The example config of `## Example: a repository you contribute to`. */
export const contributorRepoExample = readFileSync(
  new URL('../packages/contracts/test/fixtures/contributor-repo-project.yaml', import.meta.url),
  'utf8',
);
/** The example config of `## Example: watch what changed after an approval`. */
export const approvalWatchExample = readFileSync(
  new URL('../packages/contracts/test/fixtures/approval-watch-project.yaml', import.meta.url),
  'utf8',
);
/** The example config of `## Example: review pull requests of other authors`. */
export const reviewsFlowExample = `projects:
  - id: web
    tracker:
      type: github-issues
      repo: example-org/web
    repos: [example-org/web]
    operatorGithubLogin: octocat
    spurProjects:
      - name: example-pr-reviewer
        role: orchestrator
    flows:
      reviews:
        mode: shadow
        orchestrator: example-pr-reviewer
operator:
  slack: U0000000000
digest:
  tz: UTC
`;
const program = createProgram({ io: { isTTY: false, stdout: () => {}, stderr: () => {} } });
type CliCommand = ReturnType<typeof createProgram>;
const operationByCommand = new Map(
  OPERATIONS.map((operation) => [operation.cli.command, operation]),
);

interface SchemaNode {
  type?: string;
  description?: string;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  items?: SchemaNode;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  const?: string;
  enum?: string[];
  default?: unknown;
  minItems?: number;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  additionalProperties?: boolean;
}

function markdown(value: unknown): string {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

/** Direct routes in bin.mjs that run before Commander and have no Commander command for help. */
export function binaryRoutes(source = binarySource): string[] {
  const registered = new Set(program.commands.map((command) => command.name()));
  const routes: string[] = [];
  for (const match of source.matchAll(
    /(?:^|\n)(?:if|} else if) \(argv\.length === 1 && ([^\n]+)\) \{/g,
  )) {
    for (const route of match[1]?.matchAll(/argv\[0\] === '([^']+)'/g) ?? []) {
      if (route[1] !== undefined && !registered.has(route[1])) routes.push(route[1]);
    }
  }
  return routes;
}

export function registeredCommands(
  root: CliCommand = program,
): { path: string; command: CliCommand }[] {
  const visit = (command: CliCommand, path: string): { path: string; command: CliCommand }[] => [
    ...(path && (command.commands.length === 0 || operationByCommand.has(path))
      ? [{ path, command }]
      : []),
    ...command.commands.flatMap((child) =>
      visit(child, path ? `${path} ${child.name()}` : child.name()),
    ),
  ];
  return visit(root, '');
}

/** Only the flags a command demands: `required` on an option means that it takes a value. */
function setupExample(path: string, command: CliCommand): string {
  const required = command.options
    .filter((option) => option.mandatory)
    .map((option) => option.flags)
    .join(' ');
  return `board ${path}${required ? ` ${required}` : ''}`;
}

/** What each `why.waitsFor.kind` means, with an example text; one row per kind in cli.md. */
const WAITS_FOR_ROWS: Record<WaitsForKind, string> = {
  turn: 'An open turn: `Review turn T4 (orchestrator:review)`; `actor` is its addressee, or `operator` once the operator took it over. A waiting holder adds `, waiting until <time> for <reason>`. A reviews task: `agent-review turn T4 (orchestrator:agent-review)`, and after a take-over during its round `turn T4 cancelled, its reviewer to be confirmed stopped (orchestrator:agent-review)`.',
  merge:
    'A human merges the PR, `merge of acme/web#42 (a human)`; with a done ticket and no live worker, `merge of acme/web#42 or close it unmerged (a human)`, or another open linked PR to merge or close. A reviews task: `merge or close of acme/web#42 (a human)`.',
  approval:
    'A human approval on GitHub: an external review, required reviewers, the review rule or a new review after requested changes.',
  ticket:
    'The ticket closes: `ticket to close` after a merge, or `ticket to close, with no open PR and no live worker`.',
  checks: 'CI on the head: `CI on <sha8>` or `green checks on <sha8>`.',
  github: 'GitHub to be readable, or to compute mergeability, the merge state or the review rule.',
  spur: "A blind source of the task's workers, Spur or a session provider; for a finished ticket, each source not yet freshly polled: `Spur and session provider codex to be readable`.",
  board:
    "The board: the first poll of the PR, a submit confirmation, the full comment history, fresh polls of the task's session sources (Spur or a session provider) and GitHub repositories not yet fresh before a done ticket completes the task, or the next dispatcher pass.",
  answer:
    'An answer to the blocks of an open cycle-limit or course-check item: `answer to B4 (curator)`.',
  work: 'Work to start in the To Do group, `work to start: an open PR or a live worker` (only an open PR after a reopen), or a worker session to end before a done ticket completes the task. A reviews task whose round was submitted with no review of ours posted: `a review of ours on acme/web#42, or a new review request: the round on <head7> ended without one`.',
  gate: "The column's exit conditions: `Review exit: no_review_on_head`.",
  done: 'Nothing: the task is done. A reviews task in `done`: `nothing: acme/web#42 ended (<reason>)`, the reason `merged`, `merged_before_review`, `closed`, `request_withdrawn` or `skipped: trivial change`; `; a reopen returns it` follows `closed`, `; a new review request returns it` follows `request_withdrawn`, `; a new head or a new review request returns it` follows `skipped: trivial change`; none of them while a dev task holds the PR.',
  archived:
    'Nothing while the task is archived: the dispatcher skips it; unarchive it to resume. A reviews task the Board archived from `done` reads `nothing: <repo>#<n> ended (<reason>)`, with `; a reopen brings the task back` after `closed`, `; a new review request brings the task back` after `request_withdrawn` or `; a new head or a new review request brings the task back` after `skipped: trivial change`, none of them while a dev task holds the PR; `task add` refuses its key. One you archived reads `nothing: the operator archived the task; a reopen of <repo>#<n> does not bring it back`. No gate carries a `waitsFor` text.',
  config: 'The project is gone from `config.yaml`: `the project in config.yaml (operator)`.',
};

export function renderCliDocs(): string {
  const lines = [
    '# CLI reference',
    '',
    '<!-- Generated by `pnpm gen`. Edit the command catalog or CLI registration instead. -->',
    '',
    'Use `board <command> --help` for interactive help. `--json` is available globally and on catalog operations; direct binary routes accept no extra arguments.',
    '',
    '## Exit codes',
    '',
    '| Code | Meaning |',
    '| --- | --- |',
    `| ${String(EXIT_CODES.ok)} | Success. |`,
    `| ${String(EXIT_CODES.refused)} | Refused or a blocking doctor check. |`,
    `| ${String(EXIT_CODES.usage)} | Invalid command, arguments, or flags. |`,
    `| ${String(EXIT_CODES.notApplied)} | A dependency prevented the action; it did not apply. |`,
    `| ${String(EXIT_CODES.config)} | Configuration or installation failure. |`,
    `| ${String(EXIT_CODES.outcomeUnknown)} | The action may have applied; inspect the result before retrying with the same key. |`,
    '',
    '## Daemon address and caller identity',
    '',
    'Catalog commands, `board token create` and MCP tool calls reach the daemon at `BOARD_DAEMON_URL`, otherwise at `http://127.0.0.1:<http.port>` from `config.yaml`. With `BOARD_DAEMON_URL` unset and `config.yaml` missing, malformed or invalid, they stop with `config` (exit 4) before sending anything; the error names both. Set `BOARD_DAEMON_URL`, or fix `config.yaml` and set `http.port`; `board doctor --offline` names what is wrong. `BOARD_DAEMON_URL` may use `http:` only on a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`); any other host needs `https:`, because the token or session is sent with each call. Catalog commands, `board token create`, MCP tool calls, `board update` and `board rollback` refuse a plain-http address on another host with `config` (exit 4) before sending anything, and the error does not repeat the address.',
    '',
    'The caller is `SPUR_SESSION` inside a Spur session, otherwise `BOARD_TOKEN`, otherwise the first `.spur-board/token` found walking upward from the working directory. The walk stops at the root of the git worktree (the first folder with a `.git` file or directory, which is still searched); outside git it stops before home. Home itself is never searched, even when it is the worktree root. A token above the worktree root, or in home, is not used: move it into a folder inside the worktree or set `BOARD_TOKEN`.',
    '',
    "Inside a Spur session the session wins over a token: `SPUR_SESSION` is sent and neither `BOARD_TOKEN` nor `.spur-board/token` is read. A session whose Spur project is in no `projects[].spurProjects` or top-level `spurProjects` of the Board's `config.yaml` is refused with `forbidden` (exit 1), and the hint names the Spur project and the fix. A session whose Spur project is listed under several Board projects acts in each with the role that project gives it.",
    '',
    '## Task keys',
    '',
    'A full GitHub key (`owner/repo#N`) names a task in any letter case of owner and repo: every command but `board task add`, which keeps its own rule and returns an existing task with `otherSpelling: true` ([how the board works](how-board-works-blocks.md)), looks up the exact spelling first, then the one task whose stored key differs from it only in letter case, and its output shows the stored key. Two tasks whose keys differ only in letter case are found only by their exact keys; any other spelling answers `not_found`, or `order_anchor_invalid` as a `board order` anchor. A Jira key matches exactly. Which commands also take the short `repo#N` form: [how the board works](how-board-works-blocks.md).',
    '',
    '## Why a task waits',
    '',
    '`board task <task> --why` starts with `why.waitsFor`: what the task waits for and who acts next. `waitsFor` follows the order of the dispatcher: a blind GitHub, a pending submit or an unconfirmed ticket first, then completion that moves the task now, then the open turn, then what completion of a done ticket still needs. The Done gate never promises a pass that cannot act. On a terminal its first line is `waits for: <text>`. `text` ends with the actor in parentheses when one acts next, `actor` is that role, `human` for a person on GitHub, or null when the board, GitHub or Spur settles it. An enabled Done gate of a task not in Done, and the To Do group gate of the column a task sits in before work starts, carry a `waitsFor` text too. On a terminal `--why` leaves out the gates of disabled columns; `--all` lists them. `--json` and output that is not a terminal always list every column. `why.alsoOn`, absent when empty, names each task of the other flow in the project that holds a linked pull request of this task.',
    '',
    '| `waitsFor.kind` | Meaning |',
    '| --- | --- |',
    ...WAITS_FOR_KINDS.map((kind) => `| \`${kind}\` | ${WAITS_FOR_ROWS[kind]} |`),
    '',
    "`board task <task> --why --json` lists in `waiting` each fact the task waits for, with its gate reason, the PR head in `head` and a one-line `text`. The texts depend on the project's `checksGate`:",
    '',
    '| Reason | `checksGate: dev` (default) | Another `checksGate` column |',
    '| --- | --- | --- |',
    '| `checks_pending` | `waiting for CI on <sha>` | `checks running, exit from <checksGate> waits for green` |',
    '| `checks_red` | not listed: the task returns to Dev | `checks red`, listed whenever red checks keep the task in Dev or a taken turn holds it in place until its submit |',
    '| `mergeable_unknown` | `waiting for GitHub to compute mergeability on <sha>` | the same |',
    '| `comment_history_incomplete` | `waiting for the board to read the full PR comment history on <sha>` | the same |',
    '',
    "Under a `checksGate` other than `dev`, Dev's gate lists `checks_not_red` instead of `checks_green`, and the `checksGate` column lists `checks_green` first. If a check still reads cancelled after workflow run selection, it reads `checks_pending` until two complete GitHub polls after the one that saw the cancellation, then `checks_red`. See [how checks affect a submit](how-board-works-waits.md).",
    '',
    'With `approvalRule: github-rules` on External Review only, its gate also lists `review_rule_satisfied`, and `waiting` can carry five more reasons, none with the sha:',
    '',
    '| Reason | Text |',
    '| --- | --- |',
    '| `review_rule_blocked` | `merge blocked by the GitHub review rule` |',
    '| `awaiting_required_reviewers` | `awaiting required reviewers: <login>, <slug>`, the list also in `reviewers` |',
    '| `changes_requested` | `changes requested` |',
    '| `merge_state_unknown` | `GitHub has not computed the merge state yet` |',
    '| `review_rule_unreadable` | `the GitHub review rule for the base branch could not be read` |',
    '',
    '## Commands',
    '',
  ];
  for (const { path, command } of registeredCommands()) {
    const operation = operationByCommand.get(path);
    const argumentsText = command.registeredArguments
      .map((arg) => (arg.required ? `<${arg.name()}>` : `[${arg.name()}]`))
      .join(' ');
    const flags = command.options
      .map((option) => `\`${option.flags}\` — ${option.description}`)
      .join('\n');
    const example = operation
      ? `${exampleCommand(operation, operation.examples[0].input)}${operation.kind === 'mutation' ? ` --key ${path.replaceAll(' ', '-')}-PROJ-123-example-1432` : ''}`
      : setupExample(path, command);
    lines.push(
      `### \`board ${path}\``,
      '',
      command.description() || operation?.description || '',
      '',
      `Arguments: ${argumentsText ? `\`${argumentsText}\`` : 'none'}.`,
      '',
      'Flags:',
      '',
      flags || 'None.',
      '',
      `Example: \`${example}\``,
      '',
    );
    if (operation) {
      lines.push(
        `Operation errors: ${operation.errors.map((code) => `\`${code}\` (exit ${String(ERRORS[code].exit)}: ${ERRORS[code].hint})`).join('; ')}.`,
        '',
      );
    } else {
      lines.push('Exit codes: see the table above; setup errors are reported by the CLI.', '');
    }
  }
  for (const route of binaryRoutes()) {
    lines.push(
      `### \`board ${route}\``,
      '',
      'Print the installed package version.',
      '',
      'Flags: none.',
      '',
      `Example: \`board ${route}\``,
      '',
      'Exit codes: 0 on success; startup errors are reported by the process.',
      '',
    );
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function constraints(node: SchemaNode): string {
  return (
    [
      node.enum ? `one of ${node.enum.join(', ')}` : undefined,
      node.const ? `must be ${node.const}` : undefined,
      node.format ? `format ${node.format}` : undefined,
      node.pattern ? `pattern ${node.pattern}` : undefined,
      node.minLength !== undefined ? `min length ${String(node.minLength)}` : undefined,
      node.minItems !== undefined ? `min items ${String(node.minItems)}` : undefined,
      node.minimum !== undefined ? `min ${String(node.minimum)}` : undefined,
      node.maximum !== undefined ? `max ${String(node.maximum)}` : undefined,
    ]
      .filter(Boolean)
      .join('; ') || '—'
  );
}

function schemaRows(root: SchemaNode): string[] {
  const rows: string[] = [];
  function visit(node: SchemaNode, path: string, required: boolean, variant = ''): void {
    const choices = node.oneOf ?? node.anyOf;
    if (choices) {
      for (const choice of choices) {
        const label =
          choice.const ?? choice.properties?.['type']?.const ?? choice.type ?? 'variant';
        visit(choice, path, required, label);
      }
      return;
    }
    if (path) {
      const label = variant ? `${path} (${variant})` : path;
      const fallback =
        node.default === undefined ? '—' : `\`${markdown(JSON.stringify(node.default))}\``;
      rows.push(
        `| \`${markdown(label)}\` | ${node.type ?? 'object'} | ${required ? 'yes' : 'no'} | ${fallback} | ${markdown(constraints(node))} | ${markdown(node.description ?? '—')} |`,
      );
    }
    for (const [name, child] of Object.entries(node.properties ?? {}))
      visit(
        child,
        path ? `${path}.${name}` : name,
        node.required?.includes(name) ?? false,
        variant,
      );
    if (node.items) visit(node.items, `${path}[]`, required, variant);
  }
  visit(root, '', true);
  return rows;
}

const SESSION_LINKS = [
  '## Orchestrator projects',
  '',
  'Use `role: orchestrator` for dedicated Spur projects that execute columns. Multiple orchestrators may belong to one board project. A named column executor must have role orchestrator or curator; the literals `operator` and `none` retain their meaning. Orchestrators have authority only for their assigned columns, without operator authority.',
  '',
  "Board-wide bindings: list a Spur project in top-level `spurProjects` to serve every board project at once. `role: orchestrator` with `columns` fills each listed column that a board project enables and leaves at `none`; `role: operator` becomes the operator of each board project that lists no operator of its own and does not list the same Spur project in another role. A project-level binding wins for its own project: a column orchestrator other than `none` (including `operator`) is kept, and a project's own operator replaces the board-wide one there. A project's own operator acts only in its project. Operator commands that name no project run for the operator token, the board-wide operator, or, without one, a Spur project every board project lists as its operator. A board-wide orchestrator is listed nowhere under `projects[].spurProjects`, and a board-wide operator never as `operator` there; one of their sessions acts on the turns, inbox, questions and doorbells of every board project they serve. A board project may list the board-wide operator's Spur project in another role, such as `role: curator`: there it holds only that role, and the board-wide operator does not serve that project. A top-level `shortName` is unique across the board. An orchestrators-channel message without a known `@<shortName>` goes to `slack.defaultAddressee`; without it, to the board-wide operator; without one, when any shortName is set, to the operator of the first board project that lists one.",
  '',
  'After an accepted session observation, existing worker links of a project changed to orchestrator are demoted to other, preserving link identity, bans and history. Known orchestrator sessions also link as other through explicit labels and manual links; sessions whose identity is unknown retain the existing manual behavior until observed. Upgrading from a version before 0.58.0: see [CHANGELOG.md](../CHANGELOG.md#upgrade-notes-from-earlier-releases).',
  '',
  '## Session links',
  '',
  "The Board links a Spur session to a task by three rules, tried in this order on every Spur poll. The first rule that names a task wins, except that a pull request match off the PR's head branch waits for the branch rule.",
  '',
  "1. Explicit label. The session's Spur link `board-worker` is read first, then `board-other`; the first whose URL parses names the task. `board-worker` links the session as worker (other for a known orchestrator), `board-other` as other. The URL is `<Jira base>/browse/KEY-12` for a Jira task or `https://github.com/<owner>/<repo>/issues/12` for a GitHub Issues task, with owner and repo matched to `tracker.repo` in any letter case, and with no trailing slash, query or fragment. A label that parses but names a task the Board does not track links nothing and turns off the next two rules for that session.",
  "2. Pull request. The session's `pr` link is a PR linked to the task, and the session's Spur project is listed in that project's `spurProjects` with `role: worker`. When the session's branch equals that PR's head branch, this rule names the task. When it differs, or the Board has no head branch for the PR yet, the branch rule runs first; only if it names no task does the session link to the PR's task, always as other.",
  "3. Branch. The session's Spur project is listed with `role: worker`, and its branch contains the task key in any letter case, not after a letter or digit and not before a digit (`WEBDEV-56` is not found in `XWEBDEV-56` or `WEBDEV-5698`), or equals the head branch of a PR linked to the task. Exactly one task must match. Sessions that share a branch in one poll stay unlinked unless the task already has a worker.",
  '',
  "Scope: a `board-worker` or `board-other` label links a session from any Spur project. The pull request and branch rules need the session's Spur project listed in that project's `spurProjects` with `role: worker`. A worker still needs its Spur project in `spurProjects`, with any role, to call `board task`, `board ask` and `board comment`.",
  '',
  "Roles: a session links to a task once, and that link keeps its first role except for orchestrator demotion described above. A session linked by the branch rule, or by the pull request rule on the PR's head branch, becomes worker when the task has no worker, otherwise other. A session linked by the pull request rule off the PR's head branch is always other. After `board unlink` removes a session, no automatic rule links it to that task again; `board link` restores it with its original role.",
  '',
  'For a GitHub Issues task, a PR in `tracker.repo` links to its issue through `link.sources` automatically only when `operatorGithubLogin` authored it; `board link` with `--pr` attaches any PR by hand, except an open PR a live reviews task was created for (`link_conflict`). A project with `flows.reviews` also discovers PRs that ask its reviewer for a review; they never link to a dev task automatically. Until that PR is linked, a session with an ordinary branch name links only through an explicit label.',
  '',
  'Setting the label: `spur spawn` cannot set links. Set it on the new session with `spur slots --session <id> --link board-worker=<url>`; inside the session, `$SPUR_SESSION` holds its ID. Build the URL from the task key: `o/r#12` is `https://github.com/o/r/issues/12`.',
  '',
  'Operator fallback: `board link <task> --session <session> --reason <value> --key <key>` links the session as worker when the task has none, otherwise as other; a known orchestrator always links as other.',
  '',
  "Reviewers: a session of a `role: worker` Spur project whose `pr` link is a PR it only reviews, on a branch other than the PR's head, links to that PR's task by the pull request rule as other, even when the task has no worker. A review session checked out on the PR's head branch links as worker when the task has none, unless it sets `board-other` to the task's URL before its `pr` link appears. A later label changes nothing, because a link keeps its first role; the operator then removes the link with `board unlink <task> --session <session> --reason <value> --key <key>`. No automatic rule links it to that task again; `board link` restores it with its original role.",
];

export function renderConfigurationDocs(): string {
  const schema = configJsonSchema() as SchemaNode;
  return [
    '# Configuration reference',
    '',
    '<!-- Generated by `pnpm gen`. Edit the config schema or secret metadata instead. -->',
    '',
    '`config.yaml` is validated by the [JSON Schema](../packages/contracts/config.schema.json). Paths below use `[]` for array entries. Required means required in that object; defaults may fill optional fields.',
    '',
    'The JSON Schema cannot express every cross-field rule. Run `board doctor --offline` after editing the file.',
    '',
    '## Spur UI session links',
    '',
    '`web.spurUiOrigin` is the optional Spur UI origin, independent of the Board web listener. The intended session link URL is `<origin>/sessions/<session id>`; when unset, the fallback is plain session IDs. Run `board doctor --json` to check reachability: `web.spurUiOrigin` warns when unset, passes on any HTTP response from the origin root, and only warns on transport errors or a short timeout; UI problems never block readiness or updates. HTTP UI origins work on any host without voice, while web.publicOrigin keeps HTTP loopback-only. Start the Spur UI or fix the origin, proxy or TLS configuration, then restart the daemon after config changes and rerun doctor. This checks the origin, not individual session pages.',
    '',
    '## config.yaml fields',
    '',
    '| Path | Type | Required | Default | Constraints | Description |',
    '| --- | --- | --- | --- | --- | --- |',
    ...schemaRows(schema),
    '',
    '## Example: green checks at External Review',
    '',
    "`projects[].checksGate` moves the wait for running checks from Dev to an enabled column right of it. With `external-review`, a task with running checks passes Dev, Review and Product Review and waits at External Review's exit; red checks still return it to Dev from any column, and Ready to Merge needs green checks. If a check still reads cancelled after workflow run selection, `dev` treats it as red immediately. Other gate columns treat it as running until two complete GitHub polls after the one that saw the cancellation, about two GitHub poll intervals, then treat it as red. The daemon reads the key at start, so a change takes effect after a restart. See [how checks affect a submit](how-board-works-waits.md).",
    '',
    '```yaml',
    checksGateExample.trimEnd(),
    '```',
    '',
    '## Example: follow the GitHub review rule at External Review',
    '',
    "`approvalRule: github-rules` on the `external-review` column makes a task leave External Review only when a reviewer other than `operatorGithubLogin` approved, nobody requested changes (GitHub's review decision or a reviewer's latest review), and the Board stored a decision for the PR head that GitHub's review rule is satisfied: a required check completed, or, when none is required, every check except skipped ones green and at least one (no checks at all also counts); and the merge state clean, unstable or with hooks. The rule is read from the base branch's branch protection and rulesets on each full PR read; when several projects poll the repo with the key, the newest read of the rule for the head counts for each of them, while each keeps its own decision. Only GitHub's answer changes the stored decision: a merge state clean, unstable or with hooks stores satisfied, and blocked with every required check completed stores a block, read as `unresolved_threads` while review threads stay unresolved, as `awaiting_required_reviewers` while GitHub reads the merge blocked and the PR has a pending review request of a user or team that can meet a review requirement GitHub still waits for: any such request while the rule's approvals are not all given (every reviewer's latest approval counts as given), and once they are, only a request GitHub marks as a code owner's, and only when the rule requires a code owner review (a request to a user whose approval already counts, a bot request and a team the token cannot see do not count; under a rule with no review requirement even a code owner request GitHub made on its own reads as `review_rule_blocked`), and as `review_rule_blocked` otherwise. An `unresolved_threads` block returns the task to Dev from External Review or any column right of it, after the submit or return of a taken turn there, and its Dev turn lists each thread, whatever `requireResolvedThreads` says. An `awaiting_required_reviewers` head waits like any external review: the task's `--why` waiting entry, the task view and the card name the logins and team slugs, no item comes at once, so set `quietAfterMs` on the column to be alerted when such a wait goes on too long: `quietAfterMs` raises `external-quiet:` when the wait runs long; another cause of the block, such as a required signature, also reads as this wait while such a request is pending. A `review_rule_blocked` head, where GitHub's branch rules block the merge and the Board cannot tell why, with the external approval in place and External Review's orchestrator `none` gives the operator one item at once while the task is in External Review. Every other read keeps the stored decision and holds the task where it is: a required check, one GitHub marks required or a context the rule lists, that is pending or missing waits as `checks_pending` unless the merge state is clean, unstable or with hooks (a listed context counts only through a run GitHub marks required, from branch protection and rulesets alike, so a run of that name from an app the branch does not require leaves it missing); a base branch rule the token cannot read, or one with more than 100 ruleset rules, waits as `review_rule_unreadable`; a merge state GitHub has not computed, behind, or a head with no decision waits as `merge_state_unknown`. GitHub's review decision requesting changes counts once the merge state is computed; a reviewer's latest review always counts. A new head starts without a decision, and once a head with no decision has stayed undecided for 30 minutes, time outside External Review included, with its merge state unknown or behind or its rule unreadable and no changes requested, GitHub's review decision on an unknown merge state included, the operator gets one item while the task is in External Review. A draft and a conflict still return the task to Dev. `board doctor` prints the rule it reads as `github.review_rule`. Without the key, or with `any-approval`, one approval by a reviewer other than `operatorGithubLogin` is enough while no such reviewer has requested changes. Remove the key before `board rollback` to a version without it.",
    '',
    '```yaml',
    approvalRuleExample.trimEnd(),
    '```',
    '',
    '## Example: mirror a GitHub Project status to Ready for Dev',
    '',
    '`source` with `type: tracker` on the `ready-for-dev` column of a `github-issues` project makes the board place tasks between `todo` and `ready-for-dev` from a single-select field of a GitHub Project, such as Status = Ready. On every poll the board reads the Project, the field and its options, and the Project items of every open issue of `tracker.repo`, in one GraphQL request of about one rate-limit point; it never lists the items of the Project. An idle task in `todo` whose issue has the value moves to `ready-for-dev`; an idle task in `ready-for-dev` whose issue has another value, no value, has left the Project or is archived there moves back to `todo`. Each move is journaled as `task_mirror_moved`. In dispatcher shadow mode a shadow column in `todo` or `ready-for-dev` follows the same read even when the real column is already right, so a `--correct` of the shadow column does not outlast the next read; that shadow-only move keeps the visit and the turns of the real column, and its event carries `shadow: true`. A shadow column in `triage` or right of `ready-for-dev` stays. A task with an open PR or a live worker, a task in `triage`, and every column right of `ready-for-dev` are never touched. Manual moves into or out of `ready-for-dev` are refused with `column_mirrored`: change the status in the Project instead; `board move --correct` still works, and the next read applies the Project again. `GITHUB_TOKEN` needs the `read:project` scope (a fine-grained token: Projects read access for the Project owner). Only a complete read moves tasks: a failed or incomplete read freezes every position and reports one of the codes `mirror_project_forbidden`, `mirror_field_not_found`, `mirror_snapshot_incomplete`, `mirror_rate_limited` or `mirror_read_failed` (see `docs/errors.md`) on the `github-project` source until the next complete read. The mirror source pauses for budget at twice `github.reserveRemaining`, before the PR sources. `board doctor` checks the Project, the field and the option as `github.mirror`. Without the key, or with `source: manual`, the column is placed by hand as before. Remove the key before `board rollback` to a version without it.',
    '',
    '```yaml',
    readyMirrorExample.trimEnd(),
    '```',
    '',
    '## Example: watch what changed after an approval',
    '',
    '`projects[].approvalWatch` names the top-level directories (`back/`) and root files (`package.json`) whose change after an approval matters for the project. For each open PR, `board status --json` lists `prSummary[].approvals[]` and `board task <key> --json` lists `links[].approvals[]`: one entry per latest approval with its `author`, `sha` and `onHead`. For an approval on an older commit, `commitsAfter` counts the commits after it up to the head, `changedAfter` lists every top-level entry they changed (`name/` for a directory, a bare name for a root file), and `watchedAfter` keeps the entries that match `approvalWatch`; a trailing `/` in either is ignored, so `back` and `back/` each match a directory or a file named `back`. Without the key every changed entry counts as watched. Merge commits, base-branch merges included, add neither commits nor entries. `notCounted` replaces the three fields when the commits cannot be counted: `history_rewritten` when the approved commit is no longer in the head history (a rebase or force-push), `rate_limit` while the GitHub budget is low, read again once it recovers, and `pr_too_large` above 100 commits. An entry without these fields is not read yet. It is a hint only: no gate, move or turn reads it. The daemon reads the key at start, so a change takes effect after a restart. Remove the key before `board rollback` to a version without it.',
    '',
    '```yaml',
    approvalWatchExample.trimEnd(),
    '```',
    '',
    '## Example: a repository you contribute to',
    '',
    "A `projects[].repos` entry is a plain `owner/name`, or an object with `repo` and its settings. Use the object form for a repository you contribute to but do not maintain, where the maintainer merges your pull requests: `watchDefaultBranch: false` stops the board from reading the default branch's checks there, so a red default branch raises no `default-branch:` item, and an item raised before the switch clears with the stored colour; board doctor then skips that branch too, unless another project still watches the same repository; `ignoreChecks: true` makes `checks_green` and `checks_not_red` pass whatever the pull request's checks read, so red or running checks you cannot fix neither hold a gate nor return the task to Dev, and `board task --why` shows the note `checks ignored for this repository` on those conditions. History and cards still show the real checks, and `reposWithoutCi` is unchanged. Under `approvalRule: github-rules`, External Review still waits for GitHub's required checks. A plain `owner/name` keeps the defaults, `watchDefaultBranch: true` and `ignoreChecks: false`. Use the plain form before `board rollback` to a version without the object form.",
    '',
    '```yaml',
    contributorRepoExample.trimEnd(),
    '```',
    '',
    '## Example: review pull requests of other authors',
    '',
    'Enable the reviews flow only for repositories whose pull request authors you trust: the reviewer agent posts its reviews on GitHub by itself, approvals included, under the reviewer account (`reviewerLogin`, by default `operatorGithubLogin`). The Board never writes to GitHub.',
    '',
    '`projects[].flows.reviews` makes the board find the open pull requests of other authors in the project repos that request a review from `reviewerLogin` or a team in `teams`, and track each as a reviews task in the columns `agent-review`, `yours`, `author`, `approved` and `done`. Start in `shadow`, the default mode, and bind the `agent-review` column in the same edit: `flows.reviews.orchestrator` names a `spurProjects` entry with `role: orchestrator`; instead, a board-wide orchestrator in top-level `spurProjects` can list `agent-review` in its `columns`. Restart the daemon while the flow is in `shadow`: it reads the config at start. Then check placement and binding: the board records where each task would go, `board status` lists the tasks with `flow: reviews` and their `shadowColumn`, no turn opens, and `board columns describe` shows the binding. Start a session in the bound Spur project and check that the `orchestrator.sessions` check of `board doctor` shows its session ID: it lists `agent-review` even with `no live session`. Shadow mode cannot check the credentials of the reviewer: the board counts only reviews by `reviewerLogin` (by default `operatorGithubLogin`), so before `mode: on` make sure the reviewer agent posts on GitHub as that account; a review under another account is accepted as a report but later reads as missing. Then set `mode: on` and restart: the board hands each due review round to the orchestrator as an `agent-review` turn. See [the reviews flow setup](how-board-works-reviews-setup.md).',
    '',
    '```yaml',
    reviewsFlowExample.trimEnd(),
    '```',
    '',
    'Adding the block is one-way for a downgrade, in `shadow` too: from the first poll the board stores the pull request facts of the flow, review request events and the reviews of `reviewerLogin` (read since 1.7.0) and how each pull request was found. Removing the block and polling are no downgrade cleanup: a pull request found for review keeps that mark on later reads, and 1.8.0 is the first release that reads it. An older release refuses a database with a newer schema. `board rollback` across a schema change restores the backup taken before the update and loses the Board changes recorded since. A downgrade by any other means is unsupported: migrations are forward-only. `board rollback` does not restore `config.yaml`, and no backup undoes a review already posted on GitHub: before a rollback to a release without reviews turns, first set `flows.reviews.mode` to `shadow` and restart, which closes the turns of the flow, and make sure no reviewer is still running or about to post; only then remove `flows.reviews` from every project and `agent-review` from the `columns` of every board-wide orchestrator, drop each such entry that no longer fills a column, and restart.',
    '',
    ...SESSION_LINKS,
    '',
    '## secrets.env keys',
    '',
    'Keep `secrets.env` private with mode `0600`. It lives beside `config.yaml` in the Board config directory, or under `BOARD_HOME` when set. Never put secret values in `config.yaml` or logs.',
    '',
    '| Key | Required when | Purpose |',
    '| --- | --- | --- |',
    ...SECRET_ENV_KEYS.map(
      ({ name, requiredWhen, purpose }) => `| \`${name}\` | ${requiredWhen} | ${purpose} |`,
    ),
    '',
  ].join('\n');
}

export async function formattedDocs(): Promise<{ cli: string; configuration: string }> {
  const [cliOptions, configOptions] = await Promise.all([
    resolveConfig(cliTarget),
    resolveConfig(configTarget),
  ]);
  return {
    cli: await format(renderCliDocs(), { ...cliOptions, parser: 'markdown' }),
    configuration: await format(renderConfigurationDocs(), {
      ...configOptions,
      parser: 'markdown',
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const docs = await formattedDocs();
  writeFileSync(cliTarget, docs.cli);
  writeFileSync(configTarget, docs.configuration);
  console.log('wrote docs/cli.md and docs/configuration.md');
}
