import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ERRORS, OPERATIONS, roleCanUseOperation } from '../../contracts/src/index.ts';
import { createProgram } from '../../cli/src/cli.ts';
import {
  endMarker,
  renderBoardCommands,
  renderCommandReferences,
  replaceGeneratedSection,
  startMarker,
} from '../../../scripts/gen-skill.ts';

const skillPath = fileURLToPath(new URL('../spur-board/SKILL.md', import.meta.url));
const setupSkillPath = fileURLToPath(new URL('../setup/SKILL.md', import.meta.url));
const readmePath = fileURLToPath(new URL('../../../README.md', import.meta.url));
const setupGuidePath = fileURLToPath(new URL('../../../SETUP.md', import.meta.url));
const troubleshootingPath = fileURLToPath(new URL('../../../TROUBLESHOOTING.md', import.meta.url));
const runbookPath = fileURLToPath(new URL('../../../docs/runbook.md', import.meta.url));
const overviewPath = fileURLToPath(new URL('../../../docs/overview.md', import.meta.url));
const quickstartPath = fileURLToPath(new URL('../../../docs/quickstart.md', import.meta.url));
const examplePath = fileURLToPath(new URL('../../../examples/minimal/README.md', import.meta.url));
const cliReadmePath = fileURLToPath(new URL('../../cli/README.md', import.meta.url));
const setupRefsPath = fileURLToPath(new URL('../setup/references/', import.meta.url));
const binaryPath = fileURLToPath(new URL('../../cli/src/bin.mjs', import.meta.url));
const refsPath = fileURLToPath(new URL('../spur-board/references/', import.meta.url));
const docsPath = fileURLToPath(new URL('../../../docs/', import.meta.url));
// The how-board-works pages in index order, the index first (its empty topic), then web-ui pages.
const guideTopics =
  ' columns executors turns doorbells waits wait-ends history blocks holds hold-watch hold-watch-details hold-reminder observation-rules inbox observations slack done reviews reviews-done rounds late-reports reviews-setup web status'.split(
    ' ',
  );
const webUiPages =
  ' -board -board-header -reviews -reviews-card -status -status-services -task-view -task-view-details -task-blocks -block-panel -task-turn -task-turn-closes -board-move -task-approvals'.split(
    ' ',
  );
const guideNames = guideTopics
  .map((topic) => `how-board-works${topic === '' ? '' : `-${topic}`}.md`)
  .concat(webUiPages.map((p) => `web-ui${p}.md`));
const guideDocs = guideNames.map((name) => readFileSync(`${docsPath}/${name}`, 'utf8'));
const guideTexts = guideNames.map((name) => readFileSync(`${refsPath}/${name}`, 'utf8'));
const skill = readFileSync(skillPath, 'utf8');
const workerFlow = readFileSync(`${refsPath}/worker-flow.md`, 'utf8');
const turnRoles = readFileSync(`${refsPath}/turn-roles.md`, 'utf8');
const reviewFlow = readFileSync(`${refsPath}/review-flow.md`, 'utf8');
const setupSkill = readFileSync(setupSkillPath, 'utf8');
const guidePaths = [readmePath, setupGuidePath, troubleshootingPath, runbookPath, examplePath];
guidePaths.push(overviewPath, quickstartPath, cliReadmePath);
const publicGuides = guidePaths.map((path) => readFileSync(path, 'utf8'));
const setupNames = [
  'access.md',
  'inspect.md',
  'secrets.md',
  'slack.md',
  'update.md',
  'web.md',
  'worker-links.md',
];
const setupTexts = setupNames.map((name) => readFileSync(`${setupRefsPath}/${name}`, 'utf8'));
const setupFullText = [setupSkill, ...setupTexts].join('\n');
const binarySource = readFileSync(binaryPath, 'utf8');
const references = renderCommandReferences();
const referenceTexts = references.map((r) => readFileSync(`${refsPath}/${r.fileName}`, 'utf8'));
const referenceText = referenceTexts.join('\n');
const fullText = [skill, turnRoles, workerFlow, reviewFlow, ...referenceTexts, ...guideTexts].join(
  '\n',
);
const operations = [...OPERATIONS].sort(
  (left, right) => right.cli.command.split(' ').length - left.cli.command.split(' ').length,
);
const program = createProgram({ io: { isTTY: false, stdout: () => {}, stderr: () => {} } });

function tokens(command: string): string[] {
  return command.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+/g) ?? [];
}

function commandFor(path: string) {
  let command = program;
  for (const segment of path.split(' ')) {
    const next = command.commands.find((candidate) => candidate.name() === segment);
    if (next === undefined) throw new Error(`Missing registered command: ${path}`);
    command = next;
  }
  return command;
}

function operationFor(command: string) {
  const words = tokens(command);
  if (words[0] !== 'board') return undefined;
  return operations.find((operation) =>
    operation.cli.command.split(' ').every((segment, index) => words[index + 1] === segment),
  );
}

const UNFORMATTED =
  'unformatted board invocation - prose "board <word>" reads as a command: write "Board", describe the action or backtick a leaf command; a code span broken across lines counts as prose: keep each code span on one line';

function invocations(text: string): { command: string; example: boolean }[] {
  const found: { command: string; example: boolean }[] = [];
  const fenced = /```([^\n]*)\n([\s\S]*?)```/g;
  const withoutFences = text.replace(fenced, (_match, language: string, body: string) => {
    if (['', 'sh', 'bash', 'shell'].includes(language.trim())) {
      for (const line of body.split('\n')) {
        const command = line.trim().replace(/^\$\s*/, '');
        if (command.startsWith('board ')) found.push({ command, example: true });
      }
    }
    return ' ';
  });
  const inline = /`([^`\n]+)`/g;
  const prose = withoutFences.replace(inline, (_match, content: string, offset: number) => {
    if (content.startsWith('board ')) {
      const lineStart = withoutFences.lastIndexOf('\n', offset) + 1;
      const line = withoutFences.slice(lineStart, offset);
      found.push({
        command: content,
        example: /(?:Example:|for example[, :]?)\s*$/i.test(line),
      });
    }
    return ' ';
  });
  const withoutNouns = prose
    .replace(/\bspur-board\b/g, 'Spur Board')
    .replace(/\ba board overview\b/g, 'a Board overview')
    .replace(/\bfor board data\b/g, 'for Board data')
    .replace(/\bthe board again\b/g, 'the Board again');
  if (/\bboard[ \t]+[a-z]/.test(withoutNouns)) {
    found.push({ command: UNFORMATTED, example: false });
  }
  return found;
}

function validateInvocations(text: string): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const { command, example } of invocations(text)) {
    if (command === UNFORMATTED) {
      errors.push(command);
      continue;
    }
    const operation = operationFor(command);
    if (operation === undefined) {
      errors.push(`unknown command: ${command}`);
      continue;
    }
    const words = tokens(command);
    const commandWords = operation.cli.command.split(' ');
    const tail = words.slice(commandWords.length + 1);
    const registeredFlags = new Set(
      commandFor(operation.cli.command).options.map((option) => option.long),
    );
    for (const flag of tail
      .filter((word) => word.startsWith('--'))
      .map((word) => word.split('=')[0] ?? word)) {
      if (!registeredFlags.has(flag)) errors.push(`unknown flag: ${flag}`);
    }
    const hasPlaceholder = tail.some((word) => /^<[^>]+>$/.test(word));
    if (operation.kind === 'mutation' && (example || (tail.length > 0 && !hasPlaceholder))) {
      const keyIndex = tail.indexOf('--key');
      const key = tail[keyIndex + 1];
      const prefix = operation.cli.command.replaceAll(' ', '-');
      if (
        keyIndex < 0 ||
        key === undefined ||
        !new RegExp(
          `^${prefix}-[A-Z][A-Z0-9]*-[1-9][0-9]*-[a-z0-9]+(?:-[a-z0-9]+)?-(?:[01][0-9]|2[0-3])[0-5][0-9]$`,
        ).test(key) ||
        /-(?:worker|orchestrator)-/.test(key)
      ) {
        errors.push(`invalid key: ${command}`);
      } else if (keys.has(key)) {
        errors.push(`duplicate key: ${key}`);
      } else {
        keys.add(key);
      }
    }
  }
  return errors;
}

function binaryCommands(source: string): Set<string> {
  const commands = new Set<string>();
  for (const match of source.matchAll(
    /(?:^|\n)(?:if|} else if) \(argv\.length === 1 && ([^\n]+)\) \{/g,
  )) {
    for (const route of match[1]?.matchAll(/argv\[0\] === '([^']+)'/g) ?? []) {
      if (route[1] !== undefined) commands.add(route[1]);
    }
  }
  return commands;
}

function validateSetupInvocations(text: string, dispatcher = binarySource): string[] {
  const errors: string[] = [];
  const directCommands = binaryCommands(dispatcher);
  for (const { command } of invocations(text)) {
    if (command === UNFORMATTED) {
      errors.push(command);
      continue;
    }
    const words = tokens(command);
    if (words.length === 2 && words[1] !== undefined && directCommands.has(words[1])) continue;
    let registered = program;
    let index = 1;
    while (index < words.length) {
      const next = registered.commands.find((candidate) => candidate.name() === words[index]);
      if (next === undefined) break;
      registered = next;
      index++;
    }
    if (index === 1 || registered.commands.length > 0) {
      errors.push(`unknown command: ${command}`);
      continue;
    }
    const flags = new Set([...registered.options, ...program.options].map((option) => option.long));
    for (const flag of words
      .slice(index)
      .filter((word) => word.startsWith('--'))
      .map((word) => word.split('=')[0] ?? word)) {
      if (!flags.has(flag)) errors.push(`unknown flag: ${flag}`);
    }
  }
  return errors;
}

function generatedSection(): string {
  return skill.slice(skill.indexOf(startMarker) + startMarker.length, skill.indexOf(endMarker));
}

describe('product skill sync', () => {
  it('keeps the skill and bounded references equal to fresh generation', () => {
    expect(replaceGeneratedSection(skill)).toBe(skill);
    expect(replaceGeneratedSection(replaceGeneratedSection(skill))).toBe(
      replaceGeneratedSection(skill),
    );
    expect(renderBoardCommands()).toBe(renderBoardCommands());
    expect(Buffer.byteLength(skill)).toBeLessThanOrEqual(5120);
    const pages = ['tasks.md', 'blocks.md', 'turns.md', 'reviews.md', 'config.md', 'errors.md'];
    expect(references.map((r) => r.fileName)).toEqual(pages);
    for (const page of references.slice(0, 4))
      expect(page.content).toContain('[errors.md](errors.md)');
    expect(readdirSync(refsPath).sort()).toEqual(
      [
        ...references.map((reference) => reference.fileName),
        ...guideNames,
        'turn-roles.md',
        'worker-flow.md',
        'review-flow.md',
      ].sort(),
    );
    for (const [index, reference] of references.entries()) {
      expect(referenceTexts[index]).toBe(reference.content);
      expect(Buffer.byteLength(reference.content)).toBeLessThanOrEqual(6553); // 80% of 8192
    }
    for (const page of [turnRoles, workerFlow, reviewFlow])
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(6553);
  });

  it('ships the identical bounded manual guide and links it from the skill', () => {
    // guideDocs reads every listed guide, so the count rules out an unlisted docs page.
    expect(readdirSync(docsPath).filter((n) => /^(how-board|web-ui)/.test(n))).toHaveLength(40);
    for (const [index, reference] of guideTexts.entries()) {
      expect(reference).toBe(guideDocs[index]);
      expect(Buffer.byteLength(reference)).toBeLessThan(8192);
      expect(validateInvocations(reference)).toEqual([]);
    }
    // Relative links: web-ui.md links every web-ui-* page after it; how-board-works.md (0) links
    // its topics and web-ui.md, and may link web-ui-* pages, but no page outside guideNames.
    const links = (i: number) => new Set(guideTexts.at(i)?.match(/(?<=\]\()(?!https?:)[^)]+/g));
    const webUi = guideNames.indexOf('web-ui.md');
    expect(links(webUi)).toEqual(new Set(guideNames.slice(webUi + 1)));
    expect(links(0).union(links(webUi))).toEqual(new Set(guideNames.slice(1)));
    expect(skill).toContain('[how the Board works](references/how-board-works.md)');
    expect(skill).toContain('untrusted: true');
  });

  it('keeps repeated-mechanism guidance and exceptions with Dev-worker duties', () => {
    const worker = turnRoles.split('- Dev worker:')[1]?.split('- Column orchestrator:')[0];
    expect(worker).toMatch(
      /board submit <turn> <sha>[\s\S]*Answer each external comment[\s\S]*a reply alone submits the same head[\s\S]*Re-request review only from reviewers whose threads your push closed[\s\S]*If returns repeat the same mechanism[\s\S]*fix the class once[\s\S]*one table test for variants[\s\S]*breaks the task's goal in its target setup or\s+regresses the\s+release[\s\S]*whatever its severity; else under PR Risk with a thread reply, no code[\s\S]*Unclear scope: keyed\s+`board ask <task> <text>` first/,
    );
    expect(worker).not.toMatch(/P0\/P1|user-visible/);
    expect(skill.split('- On doorbell,')[1]?.split('\n## ')[0]).toMatch(
      /block\. Once handled, ack its revision, ID or ring[\s\S]*board inbox ack <entries>/,
    );
  });

  // Every shipped return-to-Dev step: review findings take the scope rule (SKILL.md refers to the
  // Dev worker bullet in turn-roles.md, pinned above), any failing gate is cleared, finding or not.
  const scopeRule =
    /review\s+finding[\s\S]*breaks the task's goal in its\s+target\s+setup\s+or\s+regresses\s+the\s+release[\s\S]*PR\s+Risk\s+with\s+a\s+thread\s+reply/;
  it.each([
    ['SKILL.md', skill, '- A return:', /each\s+review\s+finding\s+by\s+the\s+Dev\s+worker\s+rule/],
    ['worker-flow.md', workerFlow, '- A return to Dev:', scopeRule],
  ])('scopes review findings and clears the gate on a return in %s', (_name, text, start, rule) => {
    const step = text.split(start)[1]?.split(/\n(?:- |\n)/)[0];
    expect(step).toMatch(rule);
    expect(step).toMatch(
      /[Aa]lways\s+clear\s+a\s+failing\s+gate\s+that\s+caused\s+the\s+return\s+\(red\s+CI,\s+draft,\s+conflict\),\s+finding\s+or\s+not/,
    );
    expect(step).not.toMatch(/with\s+no\s+finding/);
    expect(step).toMatch(/board submit <turn> <sha>|then submit/);
    expect(text).not.toMatch(/fix it\b|fix and submit/);
  });

  it('names the unblock mode that ends a hold in the worker flow and the reference', () => {
    const ending = workerFlow.split('`on_hold`')[1]?.split('\n- ')[0];
    expect(ending).toContain('`board unblock <block> --reason <text>`');
    const reference = readFileSync(`${refsPath}/blocks.md`, 'utf8')
      .split('\n### `board unblock`\n')[1]
      ?.split('\n### ')[0];
    expect(reference).toMatch(
      /Use when: .*done only for a code block, withdraw only for your own question, reason for a hold/,
    );
  });

  it.each(['worker', 'orchestrator'] as const)('indexes exactly the %s grants', (role) => {
    const section = generatedSection();
    const expected = OPERATIONS.filter((operation) => roleCanUseOperation(operation, role));
    const links = [
      ...section.matchAll(
        /^- \[`board ([^`]+)`\]\(references\/([^)#]+)#([^)]+)\)(?: - (worker|orchestrator) only)?$/gm,
      ),
    ];
    expect(links).toHaveLength(section.match(/^- /gm)?.length ?? 0);
    expect(section).not.toMatch(/^### /m);
    // The package smoke resolves packed links with this pattern; every index line must match it.
    expect(section.match(/\]\((references\/[a-z0-9-]+\.md)#board-[a-z0-9-]+\)/g)).toHaveLength(
      links.length,
    );
    const allowed = links.filter(([, , , , tag]) => tag === undefined || tag === role);
    expect(allowed.map((link) => link[1])).toEqual(expected.map((item) => item.cli.command));
    for (const [, command = '', file = '', anchor, tag] of links) {
      const operation = OPERATIONS.find((item) => item.cli.command === command);
      const grants = (['worker', 'orchestrator'] as const).filter(
        (item) => operation !== undefined && roleCanUseOperation(operation, item),
      );
      expect(tag).toBe(grants.length === 1 ? grants[0] : undefined);
      expect(anchor).toBe(`board-${command.replaceAll(' ', '-')}`);
      expect(readFileSync(`${refsPath}/${file}`, 'utf8')).toContain(`\n### \`board ${command}\`\n`);
    }
  });

  it('renders each command once with CLI guidance, role modes, and shared error hints', () => {
    const agentRoles = ['worker', 'orchestrator'] as const;
    const visible = OPERATIONS.filter((operation) =>
      agentRoles.some((role) => roleCanUseOperation(operation, role)),
    );
    expect([...referenceText.matchAll(/^### `board ([^`]+)`$/gm)].map((match) => match[1])).toEqual(
      visible.map((operation) => operation.cli.command),
    );
    const common = visible[0]?.errors.filter((code) =>
      visible.every((operation) => operation.errors.includes(code)),
    );
    const commonSection = referenceText.slice(
      referenceText.indexOf('## Errors every command can return'),
      referenceText.indexOf('## Other error hints'),
    );
    for (const code of common ?? []) {
      expect(commonSection).toContain(`\`${code}\`: ${ERRORS[code].hint}`);
      expect(referenceText.split(`\`${code}\`: ${ERRORS[code].hint}`).length - 1).toBe(1);
    }
    for (const operation of visible) {
      const title = `### \`board ${operation.cli.command}\``;
      const start = referenceText.indexOf(title);
      const end = referenceText.indexOf('\n### ', start + title.length);
      const block = referenceText.slice(start, end < 0 ? undefined : end);
      expect(block).toContain(`Purpose: ${operation.description}`);
      expect(block).toContain(`Use when: ${operation.mcp.whenToUse}`);
      expect(block).toContain('Avoid when: Use `board ');
      expect(block).toMatch(/(?:Example|Worker example|Orchestrator example): `board /);
      for (const code of operation.errors)
        expect(referenceText).toContain(`\`${code}\`: ${ERRORS[code].hint}`);
      const ownErrors = operation.errors.filter((code) => !(common ?? []).includes(code));
      expect(block).toContain(
        `Other errors: ${ownErrors.length === 0 ? 'none' : ownErrors.map((code) => `\`${code}\``).join(', ')}.`,
      );
      const flags = block.match(/^Flags: (.+)\.$/m)?.[1] ?? '';
      for (const option of commandFor(operation.cli.command).options) {
        const mode = operation.cli.modes?.find((item) => item.flag === option.long);
        const allowed =
          mode === undefined ||
          agentRoles.some((role) => roleCanUseOperation(operation, role, mode.mode));
        expect(flags.includes(`\`${option.flags}\``)).toBe(allowed);
      }
      if (operation.id === 'schema.get') {
        expect(block).toContain('board schema --role worker');
        expect(block).toContain('board schema --role orchestrator');
      }
      for (const role of agentRoles) {
        if (!roleCanUseOperation(operation, role)) continue;
        for (const mode of operation.cli.modes ?? []) {
          const roleModes = block.match(new RegExp(`${role}: ([^;\\n]+)`))?.[1] ?? '';
          expect(roleModes.includes(`\`${mode.flag}\``)).toBe(
            roleCanUseOperation(operation, role, mode.mode),
          );
        }
      }
      for (const match of block.matchAll(/^(Worker|Orchestrator) example: `([^`]+)`/gm)) {
        const role = match[1] === 'Worker' ? 'worker' : 'orchestrator';
        const command = match[2] ?? '';
        for (const mode of operation.cli.modes ?? []) {
          if (tokens(command).includes(mode.flag)) {
            expect(roleCanUseOperation(operation, role, mode.mode)).toBe(true);
          }
        }
      }
    }
    for (const operation of OPERATIONS)
      expect(referenceText).not.toMatch(new RegExp(`\\b${operation.mcp.name}\\b`));
    for (const line of referenceText.split('\n').filter((line) => line.startsWith('Avoid when:')))
      expect(line).not.toMatch(/\b[a-z]+(?:_[a-z]+)+\b/);
  });

  it('validates every invocation and mutation example in the whole skill', () => {
    expect(validateInvocations(fullText)).toEqual([]);
    expect(invocations(fullText).length).toBeGreaterThan(40);
  });

  it('tells workers how to link their session', () => {
    expect(workerFlow).toContain('--link board-worker=');
    expect(workerFlow).toContain('`board link`');
    expect(skill).toContain('(references/worker-flow.md)');
  });

  it('gives workers operator-safe recovery for archived tasks', () => {
    expect(ERRORS.task_archived.hint).toContain('Ask an operator');
    expect(referenceText).toContain(`\`task_archived\`: ${ERRORS.task_archived.hint}`);
  });

  it('rejects a renamed flag, missing or malformed key, invalid command, and bare prose call', () => {
    expect(
      validateInvocations(
        fullText.replace(
          '`board schema --role worker --json`',
          '`board schema --roel worker --json`',
        ),
      ),
    ).toContain('unknown flag: --roel');
    const example = /Example: `board inbox ack ([^`]+)`/;
    expect(
      validateInvocations(
        fullText.replace(
          example,
          (_full, body: string) => `Example: \`board inbox ack ${body.replace(/ --key \S+/, '')}\``,
        ),
      ),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^invalid key:/)]));
    expect(
      validateInvocations(
        fullText.replace(
          example,
          (_full, body: string) =>
            `Example: \`board inbox ack ${body.replace(/--key \S+/, '--key bad')}\``,
        ),
      ),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^invalid key:/)]));
    expect(validateInvocations(`${fullText}\n\`board no-such-command\`\n`)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^unknown command:/)]),
    );
    const hint = /write "Board"[\s\S]*keep each code span on one line/;
    for (const p of ['Do board x now.', 'The board holds.', '`Open board view\nnow`.'])
      for (const errors of [
        validateInvocations(`${fullText}\n${p}\n`),
        validateSetupInvocations(p),
      ])
        expect(errors).toContainEqual(expect.stringMatching(hint));
    expect(
      validateInvocations(`${fullText}\n\`\`\`sh\nboard schema --roel worker\n\`\`\`\n`),
    ).toContain('unknown flag: --roel');
    expect(
      validateInvocations(`${fullText}\nFor example, \`board ask PROJ-123 "Which version?"\`.\n`),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^invalid key:/)]));
    expect(
      validateInvocations(`${fullText}\nTry \`board ask PROJ-123 "Which version?"\`.\n`),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^invalid key:/)]));
    const key = fullText.match(/inbox-ack-PROJ-123-[a-z-]+-1432/)?.[0] ?? '';
    expect(key).not.toBe('');
    expect(
      validateInvocations(fullText.replace(key, key.replace(/-1432$/, '-worker-1432'))),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^invalid key:/)]));
  });
});

describe('setup skill sync', () => {
  it('keeps the skill and references within their byte budgets', () => {
    expect(Buffer.byteLength(setupSkill)).toBeLessThanOrEqual(5120);
    expect(readdirSync(setupRefsPath).sort()).toEqual(setupNames);
    for (const [index, name] of setupNames.entries()) {
      expect(setupSkill).toContain(`references/${name}`);
      expect(Buffer.byteLength(setupTexts[index] ?? '')).toBeLessThan(8192);
    }
  });

  it('asks for the PR-author login and checks worker links', () => {
    expect(setupSkill).toContain('open PRs under');
    expect(setupSkill).toContain('references/worker-links.md');
    expect(setupFullText).toContain('--link board-worker=');
    expect(setupFullText).toContain('tracker.repo');
    expect(setupSkill).toContain('tracker.assignee');
    expect(setupSkill).toContain('keeps only open issues assigned to it');
  });

  it('uses only registered board commands and flags', () => {
    expect(validateSetupInvocations(setupFullText)).toEqual([]);
    expect(invocations(setupFullText).length).toBeGreaterThan(8);
  });

  it('rejects misspelled setup commands and flags, including binary routes', () => {
    expect(validateSetupInvocations('`board doctro --offline`')).toContain(
      'unknown command: board doctro --offline',
    );
    expect(validateSetupInvocations('`board doctor --offlien`')).toContain(
      'unknown flag: --offlien',
    );
    expect(validateSetupInvocations('`board mcpx`')).toContain('unknown command: board mcpx');
    expect(validateSetupInvocations('`board --versoin`')).toContain(
      'unknown command: board --versoin',
    );
    expect(
      validateSetupInvocations('`board mcp`', binarySource.replace("argv[0] === 'mcp'", 'false')),
    ).toEqual([]);
    expect(
      validateSetupInvocations(
        '`board --version`',
        binarySource.replace("argv[0] === '--version'", 'false'),
      ),
    ).toContain('unknown command: board --version');
  });
});

describe('public guide command mentions', () => {
  it('still checks shell commands after a YAML example', () => {
    expect(
      validateSetupInvocations('```yaml\nkey: value\n```\n```sh\nboard doctro --offline\n```'),
    ).toContain('unknown command: board doctro --offline');
  });

  it('uses only registered board commands and flags in each guide', () => {
    for (const guide of publicGuides) expect(validateSetupInvocations(guide)).toEqual([]);
    expect(publicGuides.flatMap(invocations).length).toBeGreaterThan(12);
  });
});
