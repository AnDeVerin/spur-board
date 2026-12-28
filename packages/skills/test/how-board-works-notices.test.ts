import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The column notice clauses of the guide, kept apart from how-board-works.test.ts, which is at
// the max-lines limit. Each row reads one section of a topic page, as that file's rows do.
const configRows = new Set(
  [
    ...readFileSync(new URL('../../../docs/configuration.md', import.meta.url), 'utf8').matchAll(
      /^\| `([^`( ]+)(?: \([a-z]+\))?` +\|/gm,
    ),
  ].map((match) => match[1] ?? ''),
);

describe('how the Board works guide: column notices', () => {
  it('names the column notice in the worker_not_reading inbox row', () => {
    const inbox = readFileSync(
      new URL('../../../docs/how-board-works-inbox.md', import.meta.url),
      'utf8',
    );
    const row = inbox.split('\n').find((line) => line.startsWith('| `worker_not_reading` |')) ?? '';
    expect(row).toMatch(
      /the recipient session of a \[column notice\]\(how-board-works-columns\.md#column-notices\) does not read it/,
    );
    expect(row).toMatch(
      /a column notice item: also when the notice is withdrawn \(the task leaves the column or is archived, or `notify` is removed or mode `on` is left\)/,
    );
  });

  it.each([
    {
      section: 'Addressees',
      topic: 'blocks',
      clauses: [
        /column\s+notice\]\(how-board-works-columns\.md#column-notices\)\s+comment\s+is\s+read\s+only\s+by\s+the\s+session\s+its\s+ring\s+goes\s+to,\s+never\s+by\s+a\s+linked\s+worker[\s\S]*only\s+a\s+session\s+of\s+that\s+Spur\s+project\s+acks\s+it\s+while\s+the\s+ring\s+is\s+unread/,
      ],
      keys: [],
    },
    {
      section: 'Column notices',
      topic: 'columns',
      clauses: [
        /`projects\[\]\.columns\[\]\.notify` on `ready-for-dev` or `done` names a Spur project of the board\s+project with role curator or orchestrator; a board-wide orchestrator is refused/,
        /each visit of a dev-flow task to that column gets one notice: a\s+`system` task comment and a ring/,
        /one linked to the task as\s+orchestrator first, else its newest live session/,
        /on `done` once no live worker is linked\s+and the worker's wrap-up turn, if any, is closed/,
        /A notice is not a turn: nothing to submit, no hold, and course checks and cycle limits do\s+not count it/,
        /Leaving the column or an archive withdraws an unread notice; the next visit gets a\s+new one/,
        /The\s+weekly\s+Done\s+archive,\s+and\s+the\s+archive\s+of\s+a\s+task\s+out\s+of\s+the\s+tracker\s+filter,\s+skip\s+a\s+task\s+whose\s+`done`\s+notice\s+is\s+not\s+raised\s+or\s+not\s+read\s+yet,\s+and\s+archive\s+it\s+on\s+a\s+later\s+pass\s+once\s+it\s+is\s+read/,
        /Enabling\s+`notify`, or a switch of `dispatcher\.mode` to `on` that moves tasks into the column, rings no task\s+already there; its next entry rings/,
        /`board config get` and `board columns describe` show each column's\s+recipient under `notify`, `null` when unset; `active: false` means no notice fires/,
      ],
      keys: ['projects[].columns[].notify'],
    },
    {
      section: 'Done wrap-up',
      topic: 'done-wrap-up',
      clauses: [
        /for the Done column's orchestrator\s+\(`projects\[\]\.columns\[\]\.orchestrator`, set there or filled board-wide\) when it has one, and the\s+worker gets none; else for the live worker; none for an operator Done, or when Done has no\s+orchestrator and no worker is live/,
        /With `projects\[\]\.columns\[\]\.notify` on `done`, its Spur project gets a\s+\[column notice\]\(how-board-works-columns\.md#column-notices\), not a turn/,
      ],
      keys: ['projects[].columns[].notify'],
    },
    {
      section: 'Doorbells',
      topic: 'doorbells',
      clauses: [
        /column notice\]\(how-board-works-columns\.md#column-notices\) rings like other doorbells/,
        /the operator gets one `notice-no-session:` item per\s+column/,
      ],
      keys: [],
    },
  ])('pins the column notice contract in $section', ({ section, topic, clauses, keys }) => {
    const guide = readFileSync(
      new URL(`../../../docs/how-board-works-${topic}.md`, import.meta.url),
      'utf8',
    );
    const heading = `## ${section}\n`;
    const start = guide.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = guide.indexOf('\n## ', start + heading.length);
    const body = guide.slice(start + heading.length, end < 0 ? undefined : end);
    for (const clause of clauses) expect(body).toMatch(clause);
    for (const key of keys) {
      expect(body).toContain(`\`${key}\``);
      expect(configRows.has(key), key).toBe(true);
    }
  });
});
