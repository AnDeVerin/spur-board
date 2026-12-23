// The blind-source banner names a session source other than Spur as `Session provider <name>`.
import { browserOperations } from '@spur-board/contracts/browser';
import { expect, it } from 'vitest';
import type { BoardSnapshot } from '../src/board/data.ts';
import { banners } from '../src/board/model.ts';
import { polled, status } from './board-fixtures.ts';

const T = '2026-11-15T14:40:00.000Z';
const blind = (name: string) =>
  polled(name, { project: null, blindReason: 'stale', stale: true, lastCompleteAt: T });
/** The banners of a live board whose last status lists `sources`. */
const bannersOf = (sources: unknown[]) =>
  banners(
    {
      status: browserOperations['status.get'].output.parse(status(undefined, sources)),
      readFailed: false,
      unreadable: false,
      stream: 'live',
      lastGoodAt: Date.parse(T),
    } as BoardSnapshot,
    'dev',
  ).map(({ text, detail }) => [text, detail]);

it('names a blind session provider and says session states may be out of date', () => {
  expect(bannersOf([polled('spur'), blind('sessions:provider')])).toEqual([
    [
      'Session provider provider has not answered since 14:40 15/11/26.',
      'Session states may be out of date.',
    ],
  ]);
  expect(bannersOf([blind('spur')])).toEqual([
    ['Spur has not answered since 14:40 15/11/26.', 'Session states may be out of date.'],
  ]);
  expect(bannersOf([blind('spur'), blind('sessions:provider')])[0]?.[0]).toBe(
    '2 sources have not answered: Spur, Session provider provider.',
  );
});
