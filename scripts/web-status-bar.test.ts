import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// Node-side, like web.test.ts: web tests may not import node:fs, and Vitest reads CSS through
// a query as an empty string. StatusBar.tsx sets the version class only while the bar has a
// session provider button (packages/web/test/status-bar-session-source-focus.test.ts).
const css = readFileSync(
  join(import.meta.dirname, '../packages/web/src/board/StatusBar.module.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

/** The body of the one block that `head` opens, up to its matching closing brace. */
function block(head: string): { body: string; rest: string } {
  const start = css.indexOf(head);
  expect(start, head).toBeGreaterThanOrEqual(0);
  expect(css.indexOf(head, start + 1), head).toBe(-1);
  const open = start + head.length;
  let depth = 1;
  let end = open;
  for (; end < css.length && depth > 0; end++) {
    if (css[end] === '{') depth++;
    if (css[end] === '}') depth--;
  }
  expect(depth, `${head} closes`).toBe(0);
  return { body: css.slice(open, end - 1), rest: css.slice(0, start) + css.slice(end) };
}

it('hides the version with a provider button only inside the narrow breakpoint', () => {
  const { body, rest } = block('@media (max-width: 760px) {');
  expect(body).toMatch(/\.version\s*\{\s*display:\s*none;\s*\}/);
  expect(rest).not.toMatch(/\.version\b/);
  // A scrolling bar would clip the Theme menu, which opens upward.
  expect(css).not.toMatch(/overflow/);
});
