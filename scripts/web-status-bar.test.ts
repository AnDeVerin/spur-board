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

it('hides the version with a provider button only below the narrow breakpoint', () => {
  const parts = css.split('@media (max-width: 760px) {');
  expect(parts).toHaveLength(2);
  const [wide = '', narrow = ''] = parts;
  expect(wide).not.toMatch(/\.version\b/);
  expect(narrow).toMatch(/\.version\s*\{\s*display:\s*none;\s*\}/);
  // A scrolling bar would clip the Theme menu, which opens upward.
  expect(css).not.toMatch(/overflow/);
});
