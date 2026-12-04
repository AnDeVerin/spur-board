// @vitest-environment happy-dom
import { browserOperations } from '@spur-board/contracts/browser';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesFilter } from '../src/board/model.ts';
import { focusRing, quiet } from '../src/ds/index.ts';
import {
  envelope,
  failure,
  hello,
  never,
  row,
  source,
  status,
  type Daemon,
} from './board-fixtures.ts';
import { all, container, mount, mountEachTest, one, press, settle } from './board-harness.ts';
import {
  ago,
  describeAnswer,
  NOW,
  request,
  reviewsColumns,
  reviewsDaemon,
  STATES,
  verdict,
  type RequestRow,
  type ReviewsState,
} from './reviews-fixtures.ts';

mountEachTest();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

const INVALIDATE = 'event: invalidate\ndata: {"projects":["a"],"tasks":[]}\n\n';
/** The stream names project `a`; the client reads it again after its 400 ms debounce. */
async function invalidate(d: Daemon) {
  d.send(INVALIDATE);
  await settle();
  await act(() => vi.advanceTimersByTimeAsync(400));
  await settle();
}
const tab = (name: 'Dev' | 'Reviews') => {
  const found = all('[role="tab"]').find((item) => item.textContent.startsWith(name));
  if (!found) throw new Error(`no tab ${name}`);
  return found;
};
const tabName = () => tab('Reviews').getAttribute('aria-label') ?? tab('Reviews').textContent;
const line = () => one('p[role="status"]');
const section = (name: string) => {
  const found = all('main section').find(
    (column) => column.querySelector('h2')?.textContent === name,
  );
  if (!found) throw new Error(`no column ${name}`);
  return found;
};
const cards = (name: string) => [
  ...section(name).querySelectorAll<HTMLElement>('a[href^="?open="]'),
];
/** The number's link of a card to its pull request on GitHub. */
const prLink = (number: number) => {
  const found = card(number).parentElement?.querySelector<HTMLElement>('a[target="_blank"]');
  if (!found) throw new Error(`no pull request link of #${String(number)}`);
  return found;
};
const card = (number: number) => one(`main a[href="?open=ex%2Frepo%23${String(number)}"]`);
const described = (element: Element) =>
  (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? `no #${id}`)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The Reviews board of `state`, read at `NOW`; `routes` replace the daemon's answers. */
async function reviews(
  state: ReviewsState,
  url = '/?flow=reviews',
  routes: Partial<Daemon['routes']> = {},
) {
  history.replaceState(null, '', url);
  const d = reviewsDaemon(state);
  Object.assign(d.routes, routes);
  mount(d, {}, () => NOW);
  await settle();
  return d;
}
const board = (...rows: RequestRow[]): ReviewsState => ({ rows, figures: [0, 0] });
const DEFAULT = STATES['default'] ?? board();

describe('the listed states', () => {
  it.each(Object.entries(STATES))(
    '%s: the line and the tab count equal the cards',
    async (_name, state) => {
      const [us, author] = state.figures;
      await reviews(state);
      expect(line().textContent).toBe(
        `${String(us)} wait for us · ${String(author)} wait for the author`,
      );
      expect(tabName()).toBe(us === 0 ? 'Reviews' : `Reviews ${String(us)}`);
      if (state.rows.length === 0)
        expect(one('main').textContent).toContain('Nobody is waiting for your review');
      else {
        // Counted from what is drawn: a card with a `draft` chip is in neither figure.
        const live = (name: string) =>
          cards(name).filter(
            (item) => ![...item.querySelectorAll('span')].some((s) => s.textContent === 'draft'),
          ).length;
        expect([live('Review') + live('Yours'), live('Author')]).toEqual([us, author]);
        expect(all('main a[href^="?open="]')).toHaveLength(state.rows.length);
        expect(all('main a[target="_blank"]')).toHaveLength(state.rows.length);
        // No link or button inside another: the number's link sits beside the card's.
        expect(all('main a a, main a button, main button a')).toEqual([]);
      }
      if (state.shows) expect(card(state.shows[0]).textContent).toContain(state.shows[1]);
      // No round runs in shadow mode.
      if (state.mode === 'shadow') expect(one('main').textContent).not.toContain('round running');
      const banner = all('[role="status"]').map((item) => item.textContent);
      expect(banner.some((text) => text.startsWith('Shadow mode'))).toBe(state.mode === 'shadow');
      expect(banner.some((text) => text.includes('has never completed a poll'))).toBe(
        state.sources !== undefined,
      );
      expect(all('main [data-frozen]')).toHaveLength(state.sources ? state.rows.length : 0);
      press(tab('Dev'), 'click');
      expect(tabName()).toBe(us === 0 ? 'Reviews' : `Reviews ${String(us)}`);
      expect(all('p[role="status"]')).toEqual([]);
    },
  );
});

describe('columns from columns.describe', () => {
  it('follow its order, each with its count, executor line, tooltip and heading', async () => {
    await reviews(DEFAULT, undefined, {
      'columns.describe': () =>
        Promise.resolve(envelope(describeAnswer(reviewsColumns().reverse()))),
    });
    expect(all('main h2').map((item) => item.textContent)).toEqual([
      'Done',
      'Approved',
      'Author',
      'Yours',
      'Review',
    ]);
    expect(section('Review').textContent).toContain('Review3the agent reviews');
    expect(section('Done').textContent).toContain('Done2closed, with the reason');
    expect(one('main [title="Review: the whole sentence."]').textContent).toBe('the agent reviews');
    const head = section('Review').querySelector('h2')?.parentElement?.parentElement;
    expect(head?.classList).toContain(quiet);
    // No sort, help or other control: the operator has no order here.
    expect(all('main button')).toEqual([]);
  });

  it('reads no orchestrator bound when Review has none', async () => {
    await reviews(DEFAULT, undefined, {
      'columns.describe': () => Promise.resolve(envelope(describeAnswer(reviewsColumns(null)))),
    });
    expect(section('Review').textContent).toContain('no orchestrator bound');
    expect(section('Review').textContent).not.toContain('the agent reviews');
  });

  it('an empty column is a spine with 0', async () => {
    await reviews(board(request(1, 'author')));
    const spine = section('Yours');
    expect(spine.textContent).toBe('0Yours');
    expect(spine.title).toBe(
      'Yours: empty · you review; the agent does not start · Yours: the whole sentence.',
    );
    expect(spine.classList).toContain(quiet);
    expect(cards('Yours')).toEqual([]);
  });

  it('skeletons and a blank line while status.get is pending', async () => {
    await reviews(DEFAULT, undefined, { 'status.get': never });
    expect(line().textContent).toBe('\u00a0');
    expect(tabName()).toBe('Reviews');
    expect(one('main').getAttribute('aria-busy')).toBe('true');
    expect(all('[data-skeleton]').length).toBeGreaterThan(0);
  });

  it('skeletons under the figures while columns.describe is pending', async () => {
    await reviews(DEFAULT, undefined, { 'columns.describe': never });
    expect(line().textContent).toContain('3 wait for us');
    expect(one('main').getAttribute('aria-busy')).toBe('true');
    expect(all('[data-skeleton]').length).toBeGreaterThan(0);
  });

  it('a failed describe says so; the next read brings the columns', async () => {
    const d = await reviews(DEFAULT, undefined, { 'columns.describe': failure });
    expect(one('main').textContent).toBe('The columns could not be read. The board tries again.');
    d.routes['columns.describe'] = () => Promise.resolve(envelope(describeAnswer()));
    d.send(hello);
    await settle();
    expect(section('Review')).toBeDefined();
  });
});

describe('the request card', () => {
  const TITLE = 'Keyboard shortcuts for the order list, with a help panel and a setting';
  const full = request(12, 'author', {
    pr: { title: TITLE, author: 'boris', headSha: `abc1234${'0'.repeat(33)}` },
    review: {
      round: 2,
      enteredAt: ago(125),
      verdict: verdict('changes_requested', {
        findings: { p1: 0, p2: 1, p3: 0 },
        boardOnly: true,
      }),
    },
  });

  it('shows number, title, author, round, head, age and marks, described to a screen reader', async () => {
    await reviews(board(full));
    const link = card(12);
    expect(link.textContent).toContain(`#12${TITLE}`);
    expect(link.title).toBe(TITLE);
    expect(link.getAttribute('aria-label')).toBe(`#12 ${TITLE}`);
    expect(link.dataset['rail']).toBe('attention');
    expect(link.parentElement?.classList).toContain(quiet);
    expect(link.classList).toContain(focusRing);
    expect(described(link)).toBe(
      'boris · round 2 · abc1234 2h 5m changes requested · 1 P2 · board only GitHub shows no such review',
    );
  });

  it('keeps the author apart from the round, the head and the reason, so only it shortens', async () => {
    const author = 'a-long-author-name';
    const done = request(13, 'done', { pr: { author }, row: { doneReason: 'skipped' } });
    await reviews(
      board(
        request(12, 'author', {
          pr: { author, headSha: 'abc1234'.padEnd(40, '0') },
          review: { round: 2 },
        }),
        done,
      ),
    );
    const beside = (number: number) => {
      const name = card(number).querySelector(`[title="${author}"]`);
      return [name?.previousElementSibling, name, name?.nextElementSibling].map(
        (item) => item?.textContent,
      );
    };
    expect(beside(12)).toEqual([undefined, author, ' · round 2 · abc1234']);
    expect(beside(13)).toEqual(['skipped: trivial change', ` · ${author}`, undefined]);
  });

  it('names no round before one was taken, and only the key without facts', async () => {
    await reviews(
      board(request(1, 'author'), request(2, 'author', { row: { prs: [], review: undefined } })),
    );
    expect(described(card(1))).toBe('anna · aaaaaa1 1h');
    expect(card(2).textContent.trim()).toBe('#2');
    expect(card(2).getAttribute('aria-label')).toBe('#2');
  });

  it('a Done row shows its reason and author; only merged before review stands out', async () => {
    const state = STATES['done-reasons'];
    if (!state) throw new Error('no state');
    await reviews(state);
    expect(cards('Done').map(described)).toEqual([
      'merged · anna',
      'closed · anna',
      'request withdrawn · anna',
      'skipped: trivial change · anna',
      'merged before review · anna',
    ]);
    expect(all('main [data-loud]').map((icon) => icon.closest('a'))).toEqual([card(84)]);
    for (const item of cards('Done')) expect(item.parentElement?.classList).toContain(quiet);
  });

  it('the number links to the pull request on GitHub and does not open the task', async () => {
    await reviews(
      board(
        full,
        request(13, 'done', { row: { doneReason: 'merged' } }),
        request(2, 'author', { row: { prs: [] } }),
        request(5, 'author', { row: { reviewPr: 'ex/repo#9' } }),
      ),
    );
    const href = (number: number) => `https://github.com/ex/repo/pull/${String(number)}`;
    // Task `ex/repo#5` is worked through pull request #9: the link names the one it opens.
    for (const [key, pull] of [
      [12, 12],
      [13, 13],
      [2, 2],
      [5, 9],
    ] as const) {
      const link = prLink(key);
      expect(link.getAttribute('href')).toBe(href(pull));
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(link.closest('a[href^="?open="]')).toBeNull();
      expect(link.parentElement).toBe(card(key).parentElement);
      expect(link.textContent).toBe(`#${String(pull)}`);
      expect(card(key).textContent).toContain(`#${String(pull)}`);
    }
    expect(prLink(5).title).toBe('Open ex/repo#9 on GitHub');
    expect(prLink(5).getAttribute('aria-label')).toBe(
      '#9, pull request on GitHub, opens in a new tab',
    );
    expect(card(5).getAttribute('aria-label')).toBe('#9');
    const link = prLink(12);
    expect(link.getAttribute('aria-label')).toBe('#12, pull request on GitHub, opens in a new tab');
    expect([...(card(12).parentElement?.querySelectorAll('a') ?? [])]).toEqual([card(12), link]);
    act(() => {
      link.focus();
    });
    expect(document.activeElement).toBe(link);
    // happy-dom follows a `_blank` link in the same window; a real browser opens a tab.
    const stay = (event: Event) => {
      event.preventDefault();
    };
    document.addEventListener('click', stay);
    try {
      press(link, 'click');
      await settle();
    } finally {
      document.removeEventListener('click', stay);
    }
    expect(location.search).toBe('?flow=reviews');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens the task panel; close keeps Reviews and focuses the card', async () => {
    await reviews(board(full));
    press(card(12), 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews&open=ex%2Frepo%2312');
    const close = document.querySelector('[role="dialog"] [aria-label="Close"]');
    if (!close) throw new Error('no close');
    press(close, 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews');
    expect(document.activeElement).toBe(card(12));
  });

  it('a filter miss dims the card and keeps the figures', async () => {
    await reviews(DEFAULT);
    const input = one('input[aria-label="Filter tasks"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '#12');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(card(12).parentElement?.dataset['dimmed']).toBeUndefined();
    expect(card(13).parentElement?.dataset['dimmed']).toBe('');
    // The number's link fades with its card.
    expect(card(13).parentElement?.contains(prLink(13))).toBe(true);
    expect(line().textContent).toContain('3 wait for us');
  });

  const parsed = (task: RequestRow) =>
    browserOperations['status.get'].output.parse(status([task])).tasks[0];
  const plain = parsed(request(12, 'author'));
  const followUp = parsed(request(5, 'author', { row: { reviewPr: 'ex/repo#9' } }));
  it.each([
    ['full key', plain, 'ex/repo#12', true],
    ['short key', plain, '#12', true],
    ['miss', plain, '#9', false],
    ['blank text', plain, '  ', true],
    ['full key of a follow-up', followUp, 'ex/repo#5', true],
    ['short key of a follow-up', followUp, '#5', true],
    ['full follow-up PR', followUp, 'EX/REPO#9', true],
    ['short follow-up PR', followUp, '#9', true],
    ['follow-up miss', followUp, '#12', false],
  ])('the filter on the %s', (_name, task, text, hit) => {
    if (task === undefined) throw new Error('no row');
    expect(matchesFilter(task, text)).toBe(hit);
  });

  it('a follow-up card stays lit for the number it shows', async () => {
    await reviews(board(request(5, 'author', { row: { reviewPr: 'ex/repo#9' } })));
    const input = one('input[aria-label="Filter tasks"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '#9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(card(5).parentElement?.dataset['dimmed']).toBeUndefined();
  });
});

describe('live updates', () => {
  it('the tab count follows the stream while Dev is open', async () => {
    const d = await reviews(board(request(12, 'agent-review')), '/');
    d.send(hello);
    await settle();
    expect(tab('Dev').getAttribute('aria-selected')).toBe('true');
    expect(tabName()).toBe('Reviews 1');
    d.routes['status.get'] = () =>
      Promise.resolve(envelope(status([request(12, 'agent-review'), request(13, 'agent-review')])));
    await invalidate(d);
    expect(tabName()).toBe('Reviews 2');
    d.routes['status.get'] = () => Promise.resolve(envelope(status([request(12, 'approved')])));
    await invalidate(d);
    expect(tabName()).toBe('Reviews');
  });

  it('a card and a Done row lose the cancelling mark when the confirmation arrives', async () => {
    const rows = (cancelling?: string) => [
      request(12, 'yours', { row: { reviewOwner: 'operator', cancelling } }),
      request(13, 'done', { row: { doneReason: 'merged', cancelling } }),
    ];
    const d = await reviews(board(...rows('T9')));
    d.send(hello);
    await settle();
    expect(described(card(12))).toContain('cancelling the round…');
    expect(card(12).dataset['rail']).toBe('attention');
    expect(described(card(13))).toBe('merged · anna cancelling the round…');
    // On a line of its own, so it never shortens the author.
    expect(card(13).querySelector('[id$="-meta"]')?.textContent).toBe('merged · anna');
    expect(card(13).dataset['rail']).toBeUndefined();
    d.routes['status.get'] = () => Promise.resolve(envelope(status(rows())));
    await invalidate(d);
    expect(one('main').textContent).not.toContain('cancelling');
    expect(card(12).dataset['rail']).toBe('none');
  });

  it('a card moves column without a reload', async () => {
    const d = await reviews(board(request(12, 'agent-review'), request(13, 'agent-review')));
    d.send(hello);
    await settle();
    expect(cards('Review')).toHaveLength(2);
    d.routes['status.get'] = () =>
      Promise.resolve(envelope(status([request(12, 'author'), request(13, 'agent-review')])));
    await invalidate(d);
    expect(cards('Author')).toEqual([card(12)]);
    expect(cards('Review')).toEqual([card(13)]);
    expect(line().textContent).toBe('1 wait for us · 1 wait for the author');
  });

  it('a refresh that changes no figure keeps the text nodes of the line', async () => {
    const d = await reviews(DEFAULT);
    d.send(hello);
    await settle();
    const nodes = () => {
      const walker = document.createTreeWalker(line(), NodeFilter.SHOW_TEXT);
      const found: Node[] = [];
      while (walker.nextNode()) found.push(walker.currentNode);
      return found;
    };
    const before = nodes();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(line(), { childList: true, characterData: true, subtree: true });
    let reads = 0;
    const answer = d.routes['status.get'];
    d.routes['status.get'] = (input) => {
      reads += 1;
      return answer(input);
    };
    await invalidate(d);
    expect(reads).toBeGreaterThan(0);
    expect(before.length).toBeGreaterThan(1);
    const after = nodes();
    expect(after).toHaveLength(before.length);
    for (const [index, node] of before.entries()) expect(after[index]).toBe(node);
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes).toEqual([]);
  });
});

describe('old data', () => {
  const BLIND = source('github:a:ex/repo', { blindReason: 'auth' });
  it('a blind pull request source freezes the cards, not the heads and spines', async () => {
    await reviews({ ...board(request(1, 'author')), sources: [BLIND] });
    expect(container().textContent).toContain('github:a:ex/repo has never completed a poll.');
    expect(all('[data-frozen]')).toEqual([card(1).parentElement]);
    // A blind source keeps the number's link.
    expect(card(1).parentElement?.querySelector('a[target="_blank"]')).not.toBeNull();
    expect(all('[data-stale]')).toEqual([]);
  });

  it('a blind Spur alone freezes nothing', async () => {
    await reviews({
      ...board(request(1, 'author')),
      sources: [source('spur', { blindReason: 'auth' })],
    });
    expect(container().textContent).toContain('Spur has never completed a poll.');
    expect(all('[data-frozen]')).toEqual([]);
  });

  it.each([
    ['alone', []],
    ['with a blind source', [BLIND]],
  ])('a failed read %s dims columns and spines once', async (_name, sources) => {
    const d = await reviews({ ...board(request(1, 'author')), sources });
    d.send(hello);
    await settle();
    d.routes['status.get'] = failure;
    await invalidate(d);
    expect(container().textContent).toContain('does not answer');
    expect(all('[data-stale]')).toEqual(all('main section'));
    expect(all('main section')).toHaveLength(5);
    expect(all('[data-frozen]')).toEqual([]);
  });

  it('a failed first read shows only its banner and a blank line', async () => {
    await reviews(board(), undefined, { 'status.get': failure });
    expect(one('main').textContent).toBe('');
    expect(line().textContent).toBe('\u00a0');
    expect(container().textContent).toContain('does not answer');
  });
});

it('the open unknown-columns list of Dev survives a switch to Reviews and back', async () => {
  await reviews({ rows: [row('ex/repo#99', 'qa'), request(1, 'author')], figures: [0, 1] }, '/');
  const list = () => one('main button[aria-controls]');
  press(list(), 'click');
  expect(list().getAttribute('aria-expanded')).toBe('true');
  press(tab('Reviews'), 'click');
  expect(card(1)).toBeDefined();
  press(tab('Dev'), 'click');
  expect(list().getAttribute('aria-expanded')).toBe('true');
});
