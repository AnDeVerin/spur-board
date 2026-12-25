// The status bar and services panel for session sources other than Spur: a `term` button and a
// shared box for each one in every state, `polling` when ok and unknown while the daemon does not
// answer. The narrow rule that hides the version is checked in scripts/web-status-bar.test.ts.
import { browserOperations } from '@spur-board/contracts/browser';
import { describe, expect, it } from 'vitest';
import { formatDataTime } from '../src/board/model.ts';
import { indicators, panelBoxes, scrollTarget } from '../src/board/services.ts';
import { HEALTHY, PR, polled, service, status } from './board-fixtures.ts';

const PROVIDER = 'sessions:provider';
const GONE = [{ key: 'Unknown while the daemon does not answer.', note: true }];
const time = formatDataTime;
const snap = (value: unknown, readFailed = false) => ({
  status: browserOperations['status.get'].output.parse(value),
  readFailed,
  unreadable: false,
  update: undefined,
  lastGoodAt: undefined,
});
/** The provider's source as core sends it: a session source belongs to no project. */
const provider = (extra: Record<string, unknown> = {}) =>
  polled(PROVIDER, { project: null, ...extra });
const blind = provider({ blindReason: 'stale', stale: true, healthySince: null });
/** Spur healthy and a jira source, with the provider source as given. */
const board = (extra: Record<string, unknown>, ...more: Record<string, unknown>[]) =>
  status(undefined, [polled('spur'), extra, ...more, polled(PR), polled('jira:a')], {
    services: [...HEALTHY, service('jira', 'healthy')],
  });

describe('session source buttons', () => {
  it('shows a term button after spur and before jira while the source is ok', () => {
    const items = indicators(snap(board(provider())), time);
    expect(items.map((item) => item.service)).toEqual([
      'daemon',
      'slack',
      'github',
      'spur',
      PROVIDER,
      'jira',
    ]);
    expect(items[4]).toEqual({
      service: PROVIDER,
      icon: 'term',
      tone: 'ok',
      word: 'polling',
      label: 'provider: polling',
      title: 'provider: polling',
    });
  });

  it.each([
    ['blind: stale', 'error', blind],
    [
      'failing',
      'error',
      provider({ failure: { code: 'mirror_read_failed', message: 'no answer' } }),
    ],
    ['waits for rate budget', 'warn', provider({ waitsForBudget: true })],
    ['never completed', 'warn', provider({ lastCompleteAt: null })],
    ['warming up', 'warn', provider({ lastCompleteAt: null, warmingUp: true })],
    ['stale', 'warn', provider({ stale: true })],
  ])('words a source that is %s with its own tone', (word, tone, source) => {
    const item = indicators(snap(board(source)), time)[4];
    expect(item).toMatchObject({ service: PROVIDER, tone, word, label: `provider: ${word}` });
    const box = panelBoxes(snap(board(source)), time)[4];
    expect(box).toMatchObject({ id: PROVIDER, health: { tone, word } });
  });

  it('keeps the source order of status.get for several extra sources, ok ones included', () => {
    const relay = polled('sessions:relay', { project: null });
    const items = indicators(snap(board(provider(), relay)), time);
    expect(items.map((item) => item.label).slice(3, 7)).toEqual([
      'spur: polling',
      'provider: polling',
      'relay: polling',
      'jira: polling',
    ]);
    const boxes = panelBoxes(snap(board(provider(), relay)), time);
    expect(boxes.map((box) => box.id).slice(3, 6)).toEqual(['spur', PROVIDER, 'sessions:relay']);
    const mixed = indicators(snap(board(blind, relay)), time);
    expect(mixed.map((item) => item.label).slice(4, 6)).toEqual([
      'provider: blind: stale',
      'relay: polling',
    ]);
  });

  it('gives an ok source a shared box after spur with the spur source rows', () => {
    const boxes = panelBoxes(snap(board(provider())), time);
    expect(boxes.map((box) => box.id).slice(0, 5)).toEqual([
      'daemon',
      'host',
      'slack',
      'spur',
      PROVIDER,
    ]);
    expect(boxes[4]).toMatchObject({
      service: PROVIDER,
      project: null,
      icon: 'term',
      name: 'provider',
      health: { tone: 'ok', word: 'polling' },
    });
    expect(boxes[4]?.rows.map((row) => row.key)).toEqual([
      'Last complete poll',
      'Last observation',
      'Freshness',
      'Warming up',
      'Budget',
    ]);
    expect(scrollTarget(boxes, PROVIDER)).toBe(PROVIDER);
    expect(scrollTarget(boxes, 'spur')).toBe('spur');
  });

  it('reads unknown while the daemon does not answer, for an ok source too', () => {
    for (const source of [provider(), blind]) {
      const failed = snap(board(source), true);
      expect(indicators(failed, time).find((item) => item.service === PROVIDER)).toMatchObject({
        label: 'provider: unknown',
        tone: 'unknown',
      });
      const box = panelBoxes(failed, time).find((item) => item.id === PROVIDER);
      expect(box?.health).toEqual({ tone: 'unknown', word: 'unknown' });
      expect(box?.rows).toEqual(GONE);
    }
  });

  it('shows no provider button or box without a session source or before the first status', () => {
    const plain = status(undefined, [polled('spur'), polled(PR), polled('jira:a')], {
      services: [...HEALTHY, service('jira', 'healthy')],
    });
    expect(indicators(snap(plain), time).map((item) => item.service)).toEqual([
      'daemon',
      'slack',
      'github',
      'spur',
      'jira',
    ]);
    expect(panelBoxes(snap(plain), time).some((box) => box.id.startsWith('sessions:'))).toBe(false);
    const none = { status: undefined, readFailed: false, unreadable: false, update: undefined };
    const before = indicators({ ...none, lastGoodAt: undefined }, time);
    expect(before.some((item) => item.service.startsWith('sessions:'))).toBe(false);
  });

  it("words a degraded Spur row from Spur's own source, not the provider's", () => {
    const degraded = status(
      undefined,
      [provider({ lastCompleteAt: null }), polled('spur', { stale: true })],
      {
        services: [...HEALTHY.filter((row) => row.service !== 'spur'), service('spur', 'degraded')],
      },
    );
    const items = indicators(snap(degraded), time);
    expect(items.find((item) => item.service === 'spur')?.label).toBe('spur: stale');
    expect(items.find((item) => item.service === PROVIDER)?.label).toBe(
      'provider: never completed',
    );
    const spurBox = panelBoxes(snap(degraded), time).find((box) => box.id === 'spur');
    expect(spurBox?.health).toEqual({ tone: 'warn', word: 'stale' });
    const blindProvider = status(undefined, [blind, polled('spur')], { services: HEALTHY });
    expect(indicators(snap(blindProvider), time).find((item) => item.service === 'spur')).toEqual(
      expect.objectContaining({ tone: 'ok', label: 'spur: polling' }),
    );
    expect(panelBoxes(snap(blindProvider), time).find((box) => box.id === 'spur')?.health).toEqual({
      tone: 'ok',
      word: 'polling',
    });
  });
});
