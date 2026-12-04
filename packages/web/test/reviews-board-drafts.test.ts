// @vitest-environment happy-dom
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSource } from '../src/board/model.ts';
import styles from '../src/board/RequestCard.module.css';
import { envelope, failure, hello, source, status, type Daemon } from './board-fixtures.ts';
import { all, mount, mountEachTest, one, settle } from './board-harness.ts';
import { ago, NOW, request, reviewsDaemon, type RequestRow } from './reviews-fixtures.ts';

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

/** The Reviews board of `rows` and `sources`, read at `NOW`. */
async function reviews(rows: RequestRow[], sources: BoardSource[] = []) {
  history.replaceState(null, '', '/?flow=reviews');
  const d = reviewsDaemon({ rows, sources, figures: [0, 0] });
  mount(d, {}, () => NOW);
  await settle();
  return d;
}
const section = (name: string) => {
  const found = all('main section').find(
    (column) => column.querySelector('h2')?.textContent === name,
  );
  if (!found) throw new Error(`no column ${name}`);
  return found;
};
/** The numbers of a column's cards, top to bottom. */
const order = (name: string) =>
  [...section(name).querySelectorAll('a[href^="?open="]')].map(
    (item) => item.getAttribute('href')?.split('%23')[1],
  );
const card = (number: number) => one(`main a[href="?open=ex%2Frepo%23${String(number)}"]`);
const faded = () =>
  all('[data-draft]').map((wrap) => wrap.querySelector('a')?.getAttribute('href')?.split('%23')[1]);
/** Request `number` in `column`, `minutes` there, a draft when `draft`. */
const at = (number: number, column: string, minutes: number, draft = false) =>
  request(number, column, { pr: { draft }, review: { enteredAt: ago(minutes) } });

describe('drafts in Author', () => {
  it('go below the ready requests and fade, and only there', async () => {
    await reviews([
      at(1, 'author', 900, true),
      at(2, 'author', 5),
      at(3, 'author', 60),
      at(4, 'author', 600, true),
      at(5, 'agent-review', 30, true),
      at(6, 'yours', 30, true),
      at(7, 'approved', 30, true),
    ]);
    expect(order('Author')).toEqual(['3', '2', '1', '4']);
    expect(faded()).toEqual(['1', '4']);
    expect(card(1).parentElement?.hasAttribute('data-draft')).toBe(true);
    expect(card(1).parentElement?.hasAttribute('data-frozen')).toBe(false);
    // The draft keeps its tag and its number's link; the count and the line still hold every card.
    expect(card(1).textContent).toContain('draft');
    expect(card(1).parentElement?.querySelector('a[target="_blank"]')).not.toBeNull();
    expect(section('Author').querySelector('h2 + span')?.textContent).toBe('4');
    expect(one('p[role="status"]').textContent).toBe('0 wait for us · 2 wait for the author');
  });

  it('move and fade on the next update when a request turns draft or ready', async () => {
    const d = await reviews([at(1, 'author', 900), at(2, 'author', 5, true)]);
    d.send(hello);
    await settle();
    expect(order('Author')).toEqual(['1', '2']);
    expect(faded()).toEqual(['2']);
    d.routes['status.get'] = () =>
      Promise.resolve(envelope(status([at(1, 'author', 900, true), at(2, 'author', 5)])));
    await invalidate(d);
    expect(order('Author')).toEqual(['2', '1']);
    expect(faded()).toEqual(['1']);
  });

  it('do not fade again inside a stale column', async () => {
    const d = await reviews([at(1, 'author', 900, true), at(2, 'author', 5)]);
    d.send(hello);
    await settle();
    d.routes['status.get'] = failure;
    await invalidate(d);
    expect(section('Author').hasAttribute('data-stale')).toBe(true);
    expect(order('Author')).toEqual(['2', '1']);
    expect(faded()).toEqual([]);
  });

  it('do not fade again on a frozen card', async () => {
    await reviews(
      [at(1, 'author', 900, true), at(2, 'author', 5)],
      [source('github:a:ex/repo', { blindReason: 'auth' })],
    );
    expect(all('[data-frozen]')).toHaveLength(2);
    expect(faded()).toEqual([]);
  });

  it('fade inside the card link, never the card, its title or the number link', async () => {
    await reviews([at(1, 'author', 900, true)]);
    const wrap = card(1).parentElement;
    const part = (name: string) => wrap?.querySelector(`.${styles[name] ?? 'missing'}`);
    expect(wrap?.hasAttribute('data-draft')).toBe(true);
    expect(card(1).className).toContain(styles['card']);
    // The meta line and marks fade inside the card link; the title and the number's link do not.
    expect(part('meta')?.parentElement).toBe(card(1));
    expect(part('marks')?.parentElement).toBe(card(1));
    expect(part('title')?.parentElement).toBe(card(1));
    expect(wrap?.querySelector('a[target="_blank"]')?.parentElement).toBe(wrap);
  });
});
