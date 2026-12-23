import { afterEach, describe, expect, it } from 'vitest';
import {
  blindSessionSource,
  readSessionSource,
  sessionComplete,
  sessionExpired,
  sessionInterval,
  sessionSourceIds,
  sessionTimes,
  sessionUnobserved,
  sessionUnseen,
} from '../../src/app/session-sources.ts';
import type { Store } from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { testConfig } from '../support/config.ts';
import { openTempStore } from '../support/store.ts';

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

const last = '2026-11-04T08:00:00.000Z';
const bound =
  Date.parse(last) + testConfig.adapters.spur.intervalMs * testConfig.thresholds.staleMultiplier;
const state = (blind_reason: string | null, last_complete_at: string | null = last) => ({
  blind_reason,
  last_complete_at,
  observed_at: last_complete_at,
});

describe('session sources', () => {
  it('lists the one configured session source', () => {
    expect(sessionSourceIds(testConfig)).toEqual(['spur']);
  });

  it('meaning 1: blind only with a blind reason', () => {
    const sources = ['spur'];
    expect(blindSessionSource(new Map([['spur', state('stale')]]), sources)).toBeDefined();
    expect(blindSessionSource(new Map([['spur', state(null)]]), sources)).toBeUndefined();
    expect(blindSessionSource(new Map(), sources)).toBeUndefined();
    expect(blindSessionSource(new Map([['other', state('auth')]]), sources)).toBeUndefined();
  });

  it('meaning 1: returns the state of the first blind session source', () => {
    const auth = { ...state('auth'), blind_message: 'Access rejected' as string | null };
    const stale = { ...state('stale'), blind_message: null };
    const states = new Map<string, typeof auth>([
      ['spur', { ...state(null), blind_message: null }],
      ['other', auth],
      ['third', stale],
    ]);
    expect(blindSessionSource(states, ['spur', 'other', 'third'])).toBe(auth);
    expect(blindSessionSource(states, ['third', 'other'])).toBe(stale);
  });

  it('meaning 2: also unseen for a source with no complete poll since start', () => {
    const complete = new Map([['spur', last]]);
    const blind = (source: string) => !complete.has(source);
    expect(sessionUnseen(blind, ['spur'])).toBe(false);
    expect(sessionUnseen(blind, ['spur', 'other'])).toBe(true);
  });

  it('meaning 3: also unobserved when not complete or expired', () => {
    const states = new Map([['spur', state(null)]]);
    expect(sessionUnobserved(testConfig, states, true, bound, ['spur'])).toBe(false);
    expect(sessionUnobserved(testConfig, states, false, bound, ['spur'])).toBe(true);
    expect(sessionUnobserved(testConfig, states, true, bound + 1, ['spur'])).toBe(true);
    expect(
      sessionUnobserved(testConfig, new Map([['spur', state('stale')]]), true, bound, ['spur']),
    ).toBe(true);
  });

  it('expires strictly past the interval bound', () => {
    const states = new Map([['spur', state(null)]]);
    expect(sessionExpired(testConfig, states, bound, ['spur'])).toBe(false);
    expect(sessionExpired(testConfig, states, bound + 1, ['spur'])).toBe(true);
    expect(
      sessionExpired(testConfig, new Map([['spur', state(null, null)]]), bound + 1, ['spur']),
    ).toBe(false);
  });

  it('is complete only when every source is', () => {
    expect(sessionComplete(new Map([['spur', last]]), ['spur'])).toBe(true);
    expect(sessionComplete(new Map([['spur', last]]), ['spur', 'other'])).toBe(false);
    expect(
      sessionComplete(
        new Map([
          ['spur', last],
          ['other', last],
        ]),
        ['spur', 'other'],
      ),
    ).toBe(true);
  });

  it('reads the interval of a session source only', () => {
    expect(sessionInterval(testConfig, 'spur')).toBe(testConfig.adapters.spur.intervalMs);
    expect(sessionInterval(testConfig, 'github:p:o/r')).toBeUndefined();
  });

  it('takes the oldest times, null when a source has none', () => {
    const later = '2026-11-04T09:00:00.000Z';
    const states = new Map([
      ['spur', state(null)],
      ['other', state(null, later)],
    ]);
    expect(sessionTimes(states, ['spur', 'other'])).toEqual({
      observedAt: last,
      lastCompleteAt: last,
    });
    expect(sessionTimes(states, ['spur', 'missing'])).toEqual({
      observedAt: null,
      lastCompleteAt: null,
    });
  });

  it("reads a session's stored source, the first configured one for an unknown id", async () => {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    await store.db
      .insertInto('session_snapshot')
      .values({ ...sampleRows.session_snapshot, id: 'sess-other', source: 'other' })
      .execute();
    expect(await readSessionSource(store.db, testConfig, 'sess-other')).toBe('other');
    expect(await readSessionSource(store.db, testConfig, 'sess-unknown')).toBe('spur');
  });
});
