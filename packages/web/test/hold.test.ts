// @vitest-environment happy-dom
import { browserOperations } from '@spur-board/contracts/browser';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { holdMark, markers } from '../src/board/card.ts';
import { Chip, type ChipTone } from '../src/ds/index.ts';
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

/** The classes a ds chip of `tone` adds to a default one. */
const toneClasses = (tone: ChipTone) => {
  const classes = (value: ChipTone) =>
    /class="([^"]*)"/
      .exec(renderToStaticMarkup(createElement(Chip, { tone: value, children: 'x' })))?.[1]
      ?.split(' ') ?? [];
  const plain = classes('default');
  return classes(tone).filter((name) => !plain.includes(name));
};
/** The text of `element` a screen reader hears: `aria-hidden` subtrees left out. */
const heard = (element: Element): string =>
  element.getAttribute('aria-hidden') === 'true'
    ? ''
    : [...element.childNodes]
        .map((node) => (node instanceof Element ? heard(node) : (node.textContent ?? '')))
        .join('');
/** What the card link's description reads to a screen reader. */
const described = (link: Element) =>
  (link.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => {
      const found = document.getElementById(id);
      return found === null ? '' : heard(found);
    })
    .join(' ')
    .replace(/\s+/g, ' ');
const link = (number: number) => one(`main a[href="?open=ex%2Frepo%23${String(number)}"]`);

describe('hold on every card', () => {
  it('is one warn mark: on hold, with the time, author and reason in the title', () => {
    expect(holdMark(parsedRow({ hold: HOLD }))).toEqual({
      tone: 'warn',
      text: 'on hold',
      title: WORDS,
      note: WORDS.slice('On hold '.length),
    });
    expect(holdMark(parsedRow({}))).toBeNull();
  });

  // Each kind mounts ex/repo#7 with the hold and ex/repo#8 without it.
  it.each([
    {
      kind: 'Dev card',
      url: '/',
      board: () => daemon([row('ex/repo#7', 'dev', { hold: HOLD }), row('ex/repo#8', 'dev')]),
    },
    {
      kind: 'Dev Done row',
      url: '/',
      board: () => daemon([row('ex/repo#7', 'done', { hold: HOLD }), row('ex/repo#8', 'done')]),
    },
    {
      kind: 'unknown-column row',
      url: '/',
      board: () =>
        daemon([
          row('ex/repo#7', 'product-review', { hold: HOLD }),
          row('ex/repo#8', 'product-review'),
        ]),
    },
    {
      kind: 'Reviews request card in an open column',
      url: '/?flow=reviews',
      board: () =>
        reviewsDaemon({
          rows: [request(7, 'agent-review', { row: { hold: HOLD } }), request(8, 'agent-review')],
          figures: [2, 0],
        }),
    },
    {
      kind: 'Reviews request card in Done',
      url: '/?flow=reviews',
      board: () =>
        reviewsDaemon({
          rows: [
            request(7, 'done', { row: { doneReason: 'merged', hold: HOLD } }),
            request(8, 'done', { row: { doneReason: 'merged' } }),
          ],
          figures: [0, 0],
        }),
    },
  ])('$kind: the on hold chip in warn with the hold in its title', async ({ url, board }) => {
    history.replaceState(null, '', url);
    mount(board(), {}, () => NOW);
    await settle();
    const titled = (number: number) =>
      [...(link(number).parentElement?.querySelectorAll('[title]') ?? [])].filter((element) =>
        element.getAttribute('title')?.startsWith('On hold'),
      );
    const [chip, ...more] = titled(7);
    expect(more).toEqual([]);
    expect(chip?.getAttribute('title')).toBe(WORDS);
    // The visible text; the Dev card hides it from a screen reader, which reads its label.
    expect((chip?.querySelector('span[aria-hidden="true"]') ?? chip)?.textContent).toBe('on hold');
    expect(toneClasses('warn').every((name) => chip?.classList.contains(name))).toBe(true);
    expect(described(link(7)).toLowerCase()).toContain(WORDS.toLowerCase());
    expect(titled(8)).toEqual([]);
    expect(link(8).parentElement?.textContent).not.toContain('on hold');
  });

  it('sits right after the block chips on a task card', () => {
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

  it('sets the attention rail on a request card', () => {
    const rail = (task: ReturnType<typeof request>) => {
      const [parsed] = parsedRows([task]);
      if (parsed === undefined) throw new Error('no row');
      return cardMarks(parsed, NOW).rail;
    };
    expect(rail(request(7, 'agent-review', { row: { hold: HOLD } }))).toBe('attention');
    expect(rail(request(7, 'agent-review'))).toBe('none');
  });

  it('the filter finds the task by the hold block id', () => {
    expect(matchesFilter(parsedRow({ hold: HOLD }), 'b21')).toBe(true);
    expect(matchesFilter(parsedRow({}), 'B21')).toBe(false);
  });

  it('mounted: filtering by the hold block id keeps the card lit', async () => {
    history.replaceState(null, '', '/');
    mount(daemon([row('ex/repo#7', 'dev', { hold: HOLD })]));
    await settle();
    const input = one('input[aria-label="Filter tasks"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'B21');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(link(7).parentElement?.dataset['dimmed']).toBeUndefined();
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
