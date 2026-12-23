// The status bar and services panel for session sources other than Spur: a `term` button and a
// shared box only while the source is not ok, kept as unknown while the daemon does not answer.
import { browserOperations } from '@spur-board/contracts/browser';
import { describe, expect, it } from 'vitest';
import { formatDataTime } from '../src/board/model.ts';
import { indicators, panelBoxes, scrollTarget } from '../src/board/services.ts';
import { HEALTHY, PR, polled, service, status } from './board-fixtures.ts';

const PROVIDER = 'sessions:provider';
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
  it('shows a term button after spur and before jira only while the source is not ok', () => {
    const items = indicators(snap(board(blind)), time);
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
      tone: 'error',
      word: 'blind: stale',
      label: 'provider: blind: stale',
      title: 'provider: blind: stale',
    });
    const warming = provider({ lastCompleteAt: null, warmingUp: true });
    expect(indicators(snap(board(warming)), time)[4]?.label).toBe('provider: warming up');
    const never = provider({ lastCompleteAt: null });
    expect(indicators(snap(board(never)), time)[4]?.label).toBe('provider: never completed');
    const ok = indicators(snap(board(provider())), time);
    expect(ok.map((item) => item.service)).not.toContain(PROVIDER);
    expect(panelBoxes(snap(board(provider())), time).map((box) => box.id)).not.toContain(PROVIDER);
  });

  it('keeps the source order of status.get for several extra sources', () => {
    const other = polled('sessions:other', { project: null, blindReason: 'auth' });
    const items = indicators(snap(board(blind, other)), time);
    expect(items.map((item) => item.label).slice(3, 6)).toEqual([
      'spur: polling',
      'provider: blind: stale',
      'other: blind: auth',
    ]);
  });

  it('gives a not-ok source a shared box after spur that its button scrolls to', () => {
    const boxes = panelBoxes(snap(board(blind)), time);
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
      health: { tone: 'error', word: 'blind: stale' },
    });
    expect(scrollTarget(boxes, PROVIDER)).toBe(PROVIDER);
    expect(scrollTarget(boxes, 'spur')).toBe('spur');
  });

  it('reads unknown while the daemon does not answer, only for a source that was not ok', () => {
    const failed = indicators(snap(board(blind), true), time);
    expect(failed.find((item) => item.service === PROVIDER)).toMatchObject({
      label: 'provider: unknown',
      tone: 'unknown',
    });
    const box = panelBoxes(snap(board(blind), true), time).find((item) => item.id === PROVIDER);
    expect(box?.health).toEqual({ tone: 'unknown', word: 'unknown' });
    expect(box?.rows).toEqual([{ key: 'Unknown while the daemon does not answer.', note: true }]);
    const okFailed = snap(board(provider()), true);
    expect(indicators(okFailed, time).map((item) => item.service)).not.toContain(PROVIDER);
    expect(panelBoxes(okFailed, time).map((item) => item.id)).not.toContain(PROVIDER);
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
  });
});
