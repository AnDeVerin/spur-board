// @vitest-environment happy-dom
import { browserOperations } from '@spur-board/contracts/browser';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { holdMarker, markers } from '../src/board/card.ts';
import { matchesFilter } from '../src/board/model.ts';
import { cardMarks } from '../src/board/reviews.ts';
import { whyRows, whySummary } from '../src/board/task-model.ts';
import { block, daemon, parsedTask, row, status, taskGet } from './board-fixtures.ts';
import { mount, mountEachTest, one, settle } from './board-harness.ts';
import { parsedRows, request, reviewsDaemon } from './reviews-fixtures.ts';

mountEachTest();

const NOW = Date.parse('2026-11-15T14:00:00.000Z');
const HOLD = {
  block: 'B21',
  reason: 'waiting for the reporter to answer in the ticket',
  author: 'agent:stand-worker/crew-ada',
  addressee: 'worker',
  since: '2026-11-15T13:00:00.000Z',
};
const WORDS =
  'On hold since 13:00 15/11/26 by crew-ada: waiting for the reporter to answer in the ticket';
const COLUMNS: Parameters<typeof whyRows>[1] = [{ id: 'todo' }, { id: 'dev' }, { id: 'done' }];

/** A `status.get` row of ex/repo#7 in Dev, parsed as the screen reads it. */
function parsedRow(extra: Record<string, unknown>) {
  const [parsed] = browserOperations['status.get'].output.parse(
    status([row('ex/repo#7', 'dev', extra)]),
  ).tasks;
  if (parsed === undefined) throw new Error('no row');
  return parsed;
}

describe('hold on the card', () => {
  it('reads on hold, with the time, author and reason in the tooltip and label', () => {
    expect(holdMarker(parsedRow({ hold: HOLD }).hold)).toEqual({
      tone: 'warn',
      icon: 'clock',
      text: 'on hold',
      title: WORDS,
      label: WORDS,
    });
    expect(holdMarker(parsedRow({}).hold)).toBeNull();
  });

  it('sits right after the block chips', () => {
    const value = parsedRow({
      hold: HOLD,
      blocks: [{ id: 'B12', addressee: 'operator', session: null }],
      returned: {
        from: 'review',
        by: 'agent:stand-orchestrator/rev-1',
        at: '2026-11-15T12:00:00.000Z',
        block: 'B13',
        findings: null,
      },
    });
    expect(markers(value, null).map((marker) => marker.text)).toEqual([
      'B12 → you',
      'on hold',
      'returned',
    ]);
  });

  it('the filter finds the task by the hold block id', () => {
    expect(matchesFilter(parsedRow({ hold: HOLD }), 'b21')).toBe(true);
    expect(matchesFilter(parsedRow({}), 'B21')).toBe(false);
  });

  it('mounted: the visible text is hidden from assistive technology, the label is not', async () => {
    mount(daemon([row('ex/repo#7', 'dev', { hold: HOLD })]));
    await settle();
    const link = one('main a[href="?open=ex%2Frepo%237"]');
    const chip = [...(link.parentElement?.querySelectorAll('span') ?? [])].find(
      (span) => span.textContent === 'on hold',
    );
    expect(chip?.getAttribute('aria-hidden')).toBe('true');
    const label = chip?.nextElementSibling;
    expect(label?.textContent).toBe(WORDS);
    expect(label?.getAttribute('aria-hidden')).toBeNull();
    const input = one('input[aria-label="Filter tasks"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'B21');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(link.parentElement?.dataset['dimmed']).toBeUndefined();
  });
});

describe('hold on the Reviews request card', () => {
  const held = request(7, 'agent-review', { row: { hold: HOLD } });
  const holdChips = (task: typeof held) =>
    cardMarks(requestRow(task), NOW).chips.filter(({ text }) => text === 'on hold');
  /** The status row of `task`, parsed. */
  function requestRow(task: typeof held) {
    const [parsed] = parsedRows([task]);
    if (parsed === undefined) throw new Error('no row');
    return parsed;
  }

  it('reads on hold in warn, with the words of the Dev card in the tooltip', () => {
    expect(holdChips(held)).toEqual([
      { tone: 'warn', text: 'on hold', title: WORDS, note: WORDS.slice('On hold '.length) },
    ]);
    expect(cardMarks(requestRow(held), NOW).rail).toBe('attention');
    expect(holdChips(request(7, 'agent-review'))).toEqual([]);
  });

  it('mounted: the chip shows the tooltip and the card description reads the hold', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    mount(reviewsDaemon({ rows: [held], figures: [1, 0] }), {}, () => NOW);
    await settle();
    const link = one('main a[href="?open=ex%2Frepo%237"]');
    const chip = [...link.querySelectorAll('span')].find((span) => span.textContent === 'on hold');
    expect(chip?.getAttribute('title')).toBe(WORDS);
    const described = (link.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ');
    expect(described).toContain(`on hold ${WORDS.slice('On hold '.length)}`);
  });
});

describe('hold on the task page', () => {
  const holdRow = {
    key: 'On hold',
    value: 'waiting for the reporter to answer in the ticket · crew-ada · 1h',
    status: 'wait',
  };
  const keys = (value: ReturnType<typeof parsedTask>) =>
    whyRows(value, COLUMNS, NOW).map((entry) => entry.key);
  const holdBlock = block({ id: 'B21', type: 'hold', addressee: 'worker' });

  it('a dev task shows the On hold row in place of the generic hold row', () => {
    const value = parsedTask({ holds: ['on_hold'], hold: HOLD }, { blocks: [holdBlock] });
    const rows = whyRows(value, COLUMNS, NOW);
    expect(rows).toContainEqual(holdRow);
    expect(rows.find((entry) => entry.key === 'Hold')).toBeUndefined();
    expect(keys(value).indexOf('On hold')).toBeLessThan(keys(value).indexOf('Open blocks'));
    // The hold has its own row: Open blocks and the summary count leave it out.
    expect(rows).toContainEqual({ key: 'Open blocks', value: 'none', status: 'pass' });
    expect(whySummary(value)).toBe('on hold · 1 failed');
  });

  it('without a hold nothing changes', () => {
    const value = parsedTask();
    expect(keys(value)).not.toContain('On hold');
    expect(whySummary(value)).toBe('1 failed');
  });

  it('a reviews task shows the On hold row before Waits for', () => {
    const reviews = { task: { ...taskGet().task, flow: 'reviews' } };
    const value = parsedTask({ holds: ['on_hold'], hold: HOLD }, reviews);
    expect(whyRows(value, COLUMNS, NOW)).toEqual([
      holdRow,
      { key: 'Waits for', value: 'Dev turn T4 (worker)', status: 'wait' },
    ]);
    expect(whySummary(value)).toBe('on hold · Dev turn T4 (worker)');
    expect(whyRows(parsedTask({}, reviews), COLUMNS, NOW)).toEqual([
      { key: 'Waits for', value: 'Dev turn T4 (worker)', status: 'wait' },
    ]);
  });

  it('an older daemon without why.hold keeps the generic hold row', () => {
    const value = parsedTask({ holds: ['on_hold'] });
    expect(whyRows(value, COLUMNS, NOW)).toContainEqual({
      key: 'Hold',
      value: 'on hold',
      status: 'wait',
    });
    expect(keys(value)).not.toContain('On hold');
  });
});
