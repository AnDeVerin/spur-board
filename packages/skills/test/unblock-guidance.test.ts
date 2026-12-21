import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Kept apart from skill-sync.test.ts, which is at the max-lines limit.
const read = (name: string) =>
  readFileSync(new URL(`../spur-board/references/${name}`, import.meta.url), 'utf8');

it('names the unblock mode that ends a hold in the worker flow and the reference', () => {
  const ending = read('worker-flow.md').split('`on_hold`')[1]?.split('\n- ')[0];
  expect(ending).toContain('`board unblock <block> --reason <text>`');
  const reference = read('blocks.md').split('\n### `board unblock`\n')[1]?.split('\n### ')[0];
  expect(reference).toMatch(
    /Use when: .*done only for a code block, withdraw only for your own question, reason for a hold/,
  );
});
