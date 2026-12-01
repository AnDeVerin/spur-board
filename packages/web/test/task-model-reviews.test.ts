import { browserOperations } from '@spur-board/contracts/browser';
import { describe, expect, it } from 'vitest';
import { linkChips, whyRows, whySummary } from '../src/board/task-model.ts';
import { parsedTask as task, row, status } from './board-fixtures.ts';

// A reviews task in the task view: its key names its pull request, it sits in a reviews column on
// no board, and its Why section shows what it waits for instead of the dev gates.

const NOW = Date.parse('2026-11-15T14:00:00.000Z');
const COLUMNS: Parameters<typeof whyRows>[1] = [{ id: 'todo' }, { id: 'dev' }, { id: 'done' }];
const BROWSE = 'https://jira.test/browse/';
const PR = { kind: 'pr' as const, ref: 'o/r#12', role: null, state: 'open' as const };

/** A parsed `status.get` row of project `a` in `column`, without a ticket. */
function parsedRow(key: string, column: string) {
  const [first] = browserOperations['status.get'].output.parse(
    status([row(key, column, { ticket: null })]),
  ).tasks;
  if (first === undefined) throw new Error('missing row');
  return first;
}

describe('a reviews task', () => {
  it('gets only its PR chip, with no ticket chip, even with a ticket browse base', () => {
    expect(linkChips([PR], 'o/r#12', null, BROWSE, parsedRow('o/r#12', 'agent-review'))).toEqual([
      {
        kind: 'pr',
        icon: 'pr',
        text: 'PR #12',
        href: 'https://github.com/o/r/pull/12',
        label: 'PR #12, o/r',
      },
    ]);
  });

  it('leaves a dev row its ticket chip for the same key', () => {
    const chips = linkChips([PR], 'o/r#12', null, BROWSE, parsedRow('o/r#12', 'dev'));
    expect(chips.map((chip) => chip.kind)).toEqual(['ticket', 'pr']);
  });

  it('shows one wait row, with the wait as the summary', () => {
    const text = 'merge or close of o/r#12 (a human)';
    const value = task(
      { column: 'agent-review', gates: [], waitsFor: { kind: 'merge', text, actor: 'human' } },
      { task: { key: 'o/r#12', project: 'a', column: 'agent-review', membership: 'active' } },
    );
    expect(whyRows(value, COLUMNS, NOW)).toEqual([
      { key: 'Waits for', value: text, status: 'wait' },
    ]);
    expect(whySummary(value)).toBe(text);
  });

  it('shows the wait as unknown when an older daemon sends none', () => {
    const value = task({ column: 'agent-review', gates: [], waitsFor: undefined });
    expect(whyRows(value, COLUMNS, NOW)).toEqual([
      { key: 'Waits for', value: 'unknown', status: 'wait' },
    ]);
    expect(whySummary(value)).toBe('unknown');
  });
});
