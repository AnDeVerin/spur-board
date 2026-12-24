import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  OPERATIONS,
  SECRET_ENV_KEYS,
  WAITS_FOR_KINDS,
  configJsonSchema,
  configSchema,
} from '../packages/contracts/src/index.ts';
import {
  approvalRuleExample,
  approvalWatchExample,
  binaryRoutes,
  checksGateExample,
  contributorRepoExample,
  formattedDocs,
  readyMirrorExample,
  registeredCommands,
  reviewsFlowExample,
} from './gen-docs.ts';
import { createProgram } from '../packages/cli/src/cli.ts';

const cli = readFileSync(new URL('../docs/cli.md', import.meta.url), 'utf8');
const configuration = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8');

describe('generated public references', () => {
  it('documents the intended Spur UI session route, fallback and reachability check', () => {
    const section = configuration.split('## Spur UI session links')[1]?.split('\n## ')[0];
    expect(section).toBeDefined();
    for (const text of [
      'web.spurUiOrigin',
      '<origin>/sessions/<session id>',
      'plain session IDs',
      '`board doctor --json`',
      'any HTTP response',
      'only warns on transport errors',
      'never block readiness or updates',
      'HTTP UI origins work on any host without voice',
      'TLS',
      'restart the daemon',
    ])
      expect(section).toContain(text);
    const doctor = registeredCommands().find(({ path }) => path === 'doctor');
    expect(doctor?.command.options.some(({ flags }) => flags.includes('--json'))).toBe(true);
  });
  it('the checksGate example parses', () => {
    const section = configuration.split('## Example: green checks at External Review')[1];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(checksGateExample);
    expect(configSchema.parse(YAML.parse(block ?? '')).projects[0]?.checksGate).toBe(
      'external-review',
    );
  });

  it('the approvalRule example parses with github-rules on External Review', () => {
    const section = configuration.split(
      '## Example: follow the GitHub review rule at External Review',
    )[1];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(approvalRuleExample);
    const project = configSchema.parse(YAML.parse(block ?? '')).projects[0];
    expect(project?.columns.find((c) => c.id === 'external-review')?.approvalRule).toBe(
      'github-rules',
    );
    for (const text of [
      'branch protection and rulesets',
      'undecided for 30 minutes',
      'returns the task to Dev',
      'whatever `requireResolvedThreads` says',
      'one item at once',
      'board rollback',
    ])
      expect(section?.split('\n## ')[0]).toContain(text);
  });

  it('the readyMirror example parses with a tracker source on ready-for-dev', () => {
    const section = configuration.split(
      '## Example: mirror a GitHub Project status to Ready for Dev',
    )[1];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(readyMirrorExample);
    const project = configSchema.parse(YAML.parse(block ?? '')).projects[0];
    expect(project?.columns.find((c) => c.id === 'ready-for-dev')?.source).toMatchObject({
      type: 'tracker',
    });
    for (const text of ['read:project', 'mirror_field_not_found', 'board rollback'])
      expect(section?.split('\n## ')[0]).toContain(text);
    const rows = configuration
      .split('\n')
      .filter((line) => line.startsWith('| `projects[].columns[].source'));
    expect(rows.map((line) => line.split('|')[1]?.trim())).toEqual([
      '`projects[].columns[].source (manual)`',
      '`projects[].columns[].source (tracker)`',
      '`projects[].columns[].source.type (tracker)`',
      '`projects[].columns[].source.project (tracker)`',
      '`projects[].columns[].source.field (tracker)`',
      '`projects[].columns[].source.value (tracker)`',
    ]);
  });

  it('the approvalWatch example parses', () => {
    const section = configuration.split('## Example: watch what changed after an approval')[1];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(approvalWatchExample);
    expect(configSchema.parse(YAML.parse(block ?? '')).projects[0]?.approvalWatch).toEqual([
      'back/',
      'front/',
      'package.json',
    ]);
    for (const text of ['watchedAfter', 'board rollback'])
      expect(section?.split('\n## ')[0]).toContain(text);
  });

  it('the contributor repo example parses with both repo settings', () => {
    const section = configuration.split('## Example: a repository you contribute to')[1];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(contributorRepoExample);
    expect(configSchema.parse(YAML.parse(block ?? '')).projects[0]?.repos).toEqual([
      { repo: 'example-org/upstream', watchDefaultBranch: false, ignoreChecks: true },
    ]);
    for (const text of [
      'watchDefaultBranch: false',
      'ignoreChecks: true',
      'checks ignored for this repository',
      'github-rules',
      'board rollback',
    ])
      expect(section?.split('\n## ')[0]).toContain(text);
    const rows = configuration
      .split('\n')
      .filter((line) => line.startsWith('| `projects[].repos[]'));
    expect(rows.map((line) => line.split('|')[1]?.trim())).toEqual([
      '`projects[].repos[] (string)`',
      '`projects[].repos[] (object)`',
      '`projects[].repos[].repo (object)`',
      '`projects[].repos[].watchDefaultBranch (object)`',
      '`projects[].repos[].ignoreChecks (object)`',
    ]);
    const ignoreChecks = rows.find((line) => line.includes('.ignoreChecks (object)'));
    expect(ignoreChecks).toContain('github-rules');
  });

  it('the reviews flow example parses in shadow with a bound orchestrator and a one-way note', () => {
    const section = configuration
      .split('## Example: review pull requests of other authors\n')[1]
      ?.split('\n## ')[0];
    const block = section?.split('```yaml\n')[1]?.split('```')[0];
    expect(block).toBe(reviewsFlowExample);
    const reviews = configSchema.parse(YAML.parse(block ?? '')).projects[0]?.flows?.reviews;
    expect(reviews?.mode).toBe('shadow');
    expect(reviews?.orchestrator).toBe('example-pr-reviewer');
    for (const text of ['agent-review', 'mode: on', 'one-way', '1.8.0', 'shadow'])
      expect(section).toContain(text);
    for (const text of ['forward-only', 'newer schema', 'config.yaml', 'columns'])
      expect(section).toContain(text);
    expect(section).not.toMatch(/\bsafe/i);
    // Shadow cannot check the reviewer account, so the example asks for it before `on`.
    expect(section).toMatch(/before `mode: on` make sure the reviewer agent posts on GitHub as/);
    // The first restart comes in shadow, before the session check and the switch to on.
    expect(section).toMatch(
      /Restart the daemon while the flow is in `shadow`[\s\S]*session ID[\s\S]*set `mode: on` and restart/,
    );
    // Every backticked command is registered, flags included; the longest registered path wins.
    const commands = registeredCommands().sort((a, b) => b.path.length - a.path.length);
    const spans = [...(section ?? '').matchAll(/`board ([^`]+)`/g)].map((match) => match[1] ?? '');
    expect(spans).toContain('rollback');
    for (const span of spans) {
      const found = commands.find(({ path }) => `${span} `.startsWith(`${path} `));
      expect(found, span).toBeDefined();
      const flags = (found?.command.options ?? []).map((option) => option.long);
      for (const flag of span.match(/--[a-z-]+/g) ?? []) expect(flags).toContain(flag);
    }
    const flows = configuration
      .split('\n')
      .find((line) => line.startsWith('| `projects[].flows` '));
    for (const text of ['one-way', 'in shadow too', '1.8.0', 'newer schema', 'forward-only'])
      expect(flows).toContain(text);
    expect(flows).toContain('does not restore config.yaml');
    expect(flows).not.toMatch(/\bsafe|Then roll back|fails while/i);
    // Rollback prep closes the turns in shadow before the block goes.
    expect(section).toMatch(
      /mode` to `shadow` and restart[\s\S]*only then remove `flows\.reviews`/,
    );
    expect(flows).toMatch(/mode to shadow and restart[\s\S]*only then remove the key/);
  });

  it('cli.md names waitsFor, every kind and --all', () => {
    const section = cli.split('## Why a task waits')[1]?.split('\n## ')[0];
    for (const text of ['`why.waitsFor`', '`waits for: <text>`', '`--all`', '`--json`'])
      expect(section).toContain(text);
    const rows = (section ?? '').replace(/ +/g, ' ');
    for (const kind of WAITS_FOR_KINDS) expect(rows).toContain(`| \`${kind}\` |`);
    const task = cli.split('\n### `board task`\n')[1]?.split('\n### ')[0];
    expect(task).toContain('`--all` — With --why on a terminal');
  });

  it('cli.md names the reviews task waits and their texts', () => {
    const section = cli.split('## Why a task waits')[1]?.split('\n## ')[0] ?? '';
    for (const text of [
      '`agent-review turn T4 (orchestrator:agent-review)`',
      'the round on <head7> ended without one',
      '`nothing: acme/web#42 ended (<reason>)`',
      '`merged_before_review`',
      '`; a reopen returns it`',
      '`; a new review request brings the task back`',
      '`skipped: trivial change`',
      '`; a new head or a new review request brings the task back`',
    ])
      expect(section).toContain(text);
  });

  it('cli.md names the review rule waits and their texts', () => {
    const section = cli.split('## Why a task waits')[1]?.split('\n## ')[0];
    expect(section).toContain('`approvalRule: github-rules` on External Review only');
    expect(section).toContain('`review_rule_satisfied`');
    const rows = (section ?? '').split('\n').map((line) => line.replace(/ +/g, ' '));
    for (const row of [
      '| `review_rule_blocked` | `merge blocked by the GitHub review rule` |',
      '| `awaiting_required_reviewers` | `awaiting required reviewers: <login>, <slug>`, the list also in `reviewers` |',
      '| `changes_requested` | `changes requested` |',
      '| `merge_state_unknown` | `GitHub has not computed the merge state yet` |',
      '| `review_rule_unreadable` | `the GitHub review rule for the base branch could not be read` |',
    ])
      expect(rows).toContain(row);
  });

  it('configuration.md names the reviewer wait and the narrowed item', () => {
    const paragraph = configuration
      .split('\n')
      .find((line) =>
        line.startsWith('`approvalRule: github-rules` on the `external-review` column'),
      );
    for (const text of [
      'as `awaiting_required_reviewers` while GitHub reads the merge blocked',
      '`quietAfterMs` raises `external-quiet:`',
      'no item comes at once, so set `quietAfterMs` on the column to be alerted when such a wait goes on too long',
      "GitHub's branch rules block the merge and the Board cannot tell why",
    ])
      expect(paragraph).toContain(text);
  });

  it('configuration.md states the grace scope', () => {
    for (const text of [
      'checksGate',
      'about two GitHub poll intervals',
      'takes effect after a restart',
      'If a check still reads cancelled after workflow run selection, `dev` treats it as red immediately.',
    ])
      expect(configuration).toContain(text);
  });

  it('cli.md names checks_pending, checks_red and both texts', () => {
    const section = cli.split('## Why a task waits')[1]?.split('\n## ')[0];
    expect(section).toBeDefined();
    for (const text of [
      '`checks_pending`',
      '`checks_red`',
      '`waiting for CI on <sha>`',
      '`checks running, exit from <checksGate> waits for green`',
      '`checks red`, listed whenever red checks keep the task in Dev or a taken turn holds it in place',
      '`checks_not_red`',
    ])
      expect(section).toContain(text);
  });

  it('renders an optional positional as [arg] in cli.md and the product skill', () => {
    const turns = readFileSync(
      new URL('../packages/skills/spur-board/references/turns.md', import.meta.url),
      'utf8',
    );
    expect(turns).toContain('Arguments: `<turn>`, `[sha]`.');
    expect(cli).toContain('Arguments: `<turn> [sha]`.');
  });

  it('keeps upgrade notes in the changelog', () => {
    expect(configuration).not.toContain('Breaking configuration change');
    expect(configuration).toContain('../CHANGELOG.md#upgrade-notes-from-earlier-releases');
    const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
    expect(changelog.split('## Upgrade notes from earlier releases')[1]).toContain(
      'orchestrator: operator',
    );
  });

  it('keeps the committed references equal to source generation', async () => {
    const rendered = await formattedDocs();
    expect(cli).toBe(rendered.cli);
    expect(configuration).toBe(rendered.configuration);
  });

  it('documents that a session outranks a token and how an unknown Spur project is refused', () => {
    const section = cli.split('## Daemon address and caller identity')[1]?.split('\n## ')[0];
    expect(section).toBeDefined();
    expect(section).toContain(
      'Inside a Spur session the session wins over a token: `SPUR_SESSION` is sent and neither `BOARD_TOKEN` nor `.spur-board/token` is read.',
    );
    expect(section).toContain(
      "A session whose Spur project is in no `projects[].spurProjects` or top-level `spurProjects` of the Board's `config.yaml` is refused with `forbidden` (exit 1), and the hint names the Spur project and the fix.",
    );
    expect(section).toContain(
      'A session whose Spur project is listed under several Board projects acts in each with the role that project gives it.',
    );
  });

  it('covers catalog, setup, and direct binary commands with registered flags', () => {
    const registered = registeredCommands();
    const expected = [...registered.map(({ path }) => path), ...binaryRoutes()];
    expect([...cli.matchAll(/^### `board ([^`]+)`$/gm)].map((match) => match[1])).toEqual(expected);
    for (const operation of OPERATIONS) {
      const heading = `### \`board ${operation.cli.command}\``;
      const section = cli.split(heading)[1]?.split('\n### ')[0];
      expect(section, operation.id).toBeDefined();
      for (const code of operation.errors) expect(section).toContain(`\`${code}\` (exit `);
      expect(section).toContain('Example: `board ');
      if (operation.kind === 'mutation') expect(section).toContain(' --key ');
    }
    for (const { path, command } of registered) {
      const section = cli.split(`### \`board ${path}\``)[1]?.split('\n### ')[0] ?? '';
      for (const option of command.options) expect(section).toContain(`\`${option.flags}\``);
    }
    expect(cli).not.toMatch(/ —$/m);
  });

  it('gives each setup command an example with the flags it demands and no other', async () => {
    const root = createProgram({ io: { isTTY: false, stdout: () => {}, stderr: () => {} } });
    const catalog = new Set<string>(OPERATIONS.map((operation) => operation.cli.command));
    const setup = registeredCommands(root).filter(({ path }) => !catalog.has(path));
    const examples = new Map<string, string>();
    for (const { path, command } of setup) {
      const section = cli.split(`### \`board ${path}\``)[1]?.split('\n### ')[0] ?? '';
      const example = /^Example: `board ([^`]+)`$/m.exec(section)?.[1] ?? '';
      examples.set(path, example);
      // The parse is real, the command does not run: some of these act on the machine.
      let parsed: Record<string, unknown> | undefined;
      command.action(() => {
        parsed = command.opts();
      });
      await root.parseAsync(example.split(' '), { from: 'user' });
      expect(Object.keys(parsed ?? {}), example).toEqual(
        command.options.filter((option) => option.mandatory).map((o) => o.attributeName()),
      );
    }
    expect(examples.get('token create')).toBe('token create --name <name> --into <dir>');
    expect(examples.get('slack manifest')).toBe('slack manifest');
  });

  it('documents config fields and every recognized secret name without values', () => {
    const schema = configJsonSchema();
    for (const name of Object.keys(schema.properties ?? {}))
      expect(configuration).toMatch(new RegExp('^\\| `' + name + '` +\\|', 'm'));
    expect(configuration).toContain('`slack.command`');
    expect(configuration).toContain('`"/board"`');
    const fieldRows = (configuration.split('## config.yaml fields')[1]?.split('\n## ')[0] ?? '')
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) => line.split(/(?<!\\)\|/).map((cell) => cell.trim()));
    expect(fieldRows.map((cells) => cells[1])).toContain('`projects[].id`');
    expect(
      fieldRows
        .filter((cells) => cells[2] !== 'object' && cells[6] === '—')
        .map((cells) => cells[1]),
    ).toEqual([]);
    const row = (name: string) =>
      configuration.split('\n').find((line) => line.startsWith(`| \`projects[].link.${name}\` `));
    const link = configuration.split('\n').find((line) => line.startsWith('| `projects[].link` '));
    expect(link).toContain('tracker.projectKeys');
    expect(link).toContain('Jira');
    expect(link).not.toContain('ignores');
    expect(row('sources')).toContain('`["closing","branch","title"]`');
    expect(row('sources')).toContain('first source that yields an issue number wins');
    expect(row('sources[]')).toContain('one of closing, branch, title');
    expect(row('branchPattern')).toContain('`"^[A-Za-z]+-([1-9][0-9]*)"`');
    expect(row('branchPattern')).toContain('PR head branch');
    expect(row('titlePattern')).toContain('`"^[a-z]+(?:\\\\([^)]*\\\\))?!?: #([1-9][0-9]*)"`');
    expect(row('titlePattern')).toContain('PR title');
    expect(configuration).not.toContain('branchPattern (github-issues)');
    const login = configuration
      .split('\n')
      .find((line) => line.startsWith('| `projects[].operatorGithubLogin` '));
    expect(login).toContain('author');
    expect(login).toContain('open PRs under');
    expect(login).toContain('by this login or by a bot (GitHub App) are not external');
    expect(login).toContain("the repo owner's and the human operator's included");
    const cycleLimit = configuration
      .split('\n')
      .find((line) => line.startsWith('| `projects[].columns[].cycleLimit` '));
    expect(cycleLimit).toContain(
      'a changes-requested review included (it is an external comment, not a separate return)',
    );
    expect(cycleLimit).not.toContain('changes requested and external comments');
    const sessionLinks = configuration.split('## Session links')[1]?.split('\n## ')[0];
    expect(sessionLinks).toBeDefined();
    for (const token of [
      'board-worker',
      'board-other',
      '/browse/',
      '/issues/',
      'role: worker',
      'any Spur project',
      'spur slots',
      '`board link',
    ])
      expect(sessionLinks).toContain(token);
    const linkSpans = [...(sessionLinks ?? '').matchAll(/`board (link|unlink) ([^`]*)`/g)];
    expect(linkSpans.map((match) => match[1])).toEqual(['link', 'unlink']);
    for (const [, path, args] of linkSpans) {
      const flags = (
        registeredCommands().find((command) => command.path === path)?.command.options ?? []
      ).map((option) => option.long);
      for (const flag of args?.match(/--[a-z-]+/g) ?? []) expect(flags).toContain(flag);
    }
    expect(
      [...configuration.matchAll(/^\| `([A-Z][A-Z_]+(?:<NAME>)?)` +\|/gm)].map((match) => match[1]),
    ).toEqual(SECRET_ENV_KEYS.map(({ name }) => name));
    expect(configuration).not.toContain('=github-test-value');
  });
});
