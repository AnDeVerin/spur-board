// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envelope, failure, hello, status, taskGet } from './board-fixtures.ts';
import { mountEachTest, press, settle } from './board-harness.ts';
import { emulateFocusFixup } from './ds-layers-helpers.ts';
import {
  area,
  button,
  click,
  describedBy,
  form,
  group,
  invalidate,
  open,
  statusLine,
  type,
} from './review-task-harness.ts';
import { OPERATOR, openRound, request, requestGet, round } from './reviews-fixtures.ts';

// The open forms of a review request while the request changes under them, and retries.

mountEachTest();
emulateFocusFixup();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const MERGED = { doneReason: 'merged' };

describe('an open form whose action turns off', () => {
  it('Take over: the submit is off with its reason, the typed reason stays, nothing is sent', async () => {
    const { d, writes } = await open();
    d.send(hello);
    await settle();
    await click('Take over…');
    type('Mine.');
    act(() => {
      button('Take over').focus();
    });
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('done', MERGED)));
    d.routes['status.get'] = () =>
      Promise.resolve(envelope(status([request(12, 'done', { row: MERGED })])));
    await invalidate(d);
    expect(button('Take over').disabled).toBe(true);
    expect(describedBy(button('Take over'))).toContain('Closed: merged. Nothing to do here.');
    expect(form()?.textContent).toContain('Closed: merged. Nothing to do here.');
    expect(area().value).toBe('Mine.');
    expect(document.activeElement).toBe(group());
    const shown = form();
    if (shown) press(shown, 'submit', { cancelable: true });
    await settle();
    expect(writes).toEqual([]);
  });

  it('New round: a draft turns the submit off and on again', async () => {
    const rows = (...roundRefusals: string[]) => [
      request(12, 'author', { review: { roundRefusals } }),
    ];
    const { d, writes } = await open(requestGet('author'), rows());
    d.send(hello);
    await settle();
    await click('New round…');
    d.routes['status.get'] = () => Promise.resolve(envelope(status(rows('draft'))));
    await invalidate(d);
    expect(button('Start round 1').disabled).toBe(true);
    expect(form()?.textContent).toContain('Draft: rounds paused.');
    const shown = form();
    if (shown) press(shown, 'submit', { cancelable: true });
    await settle();
    expect(writes).toEqual([]);
    d.routes['status.get'] = () => Promise.resolve(envelope(status(rows())));
    await invalidate(d);
    expect(button('Start round 1').disabled).toBe(false);
    expect(form()?.textContent).not.toContain('Draft');
  });

  it('Take over whose reply was lost: the request is yours, so it is off without a retry text', async () => {
    const { d } = await open();
    d.send(hello);
    await settle();
    d.routes['review.take'] = failure;
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    expect(form()?.textContent).toContain('Send again to retry.');
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('yours', OPERATOR)));
    await invalidate(d);
    expect(button('Take over').disabled).toBe(true);
    expect(form()?.textContent).toContain('This request is already yours.');
    expect(form()?.textContent).not.toContain('Send again to retry.');
    expect(area().value).toBe('Mine.');
  });
});

describe('New round after a lost reply', () => {
  const OPEN = { outcome: null, endedAt: null };
  const first = (extra = {}) => round({ turn: 'T1', ...extra });
  const second = (extra = {}) => round({ number: 2, turn: 'T2', ...extra });
  const taken = (id: string) => ({ turn: openRound(id) });
  const untaken = (id: string) => ({ turn: openRound(id, { taken: null }) });
  // Round 1 ended before a new round 2 was asked for (T2), or runs and round 2 is queued behind it.
  it.each<[string, boolean, Record<string, unknown>]>([
    ['waits', false, { ...untaken('T2'), rounds: [first(), second(OPEN)] }],
    ['runs', false, { ...taken('T2'), rounds: [first(), second(OPEN)] }],
    ['finished', false, { rounds: [first(), second()] }],
    ['waits', true, { ...taken('T1'), rounds: [first(OPEN)] }],
    ['runs', true, { ...taken('T2'), rounds: [first(), second(OPEN)] }],
    ['finished', true, { rounds: [first(), second()] }],
  ])('the round %s, queued %s: the retry says round 2', async (_state, queued, later) => {
    const before = queued ? { ...taken('T1'), rounds: [first(OPEN)] } : { rounds: [first()] };
    const { d, writes } = await open(requestGet('agent-review', {}, before), [
      request(12, 'agent-review'),
    ]);
    d.send(hello);
    await settle();
    d.routes['review.round'] = failure;
    await click('New round…');
    await click(queued ? 'Queue round 2' : 'Start round 2');
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('agent-review', {}, later)));
    await invalidate(d);
    // The form offers the same request, never one more round.
    expect(form()?.textContent).toContain('Sends the same request again');
    expect(form()?.textContent).not.toContain('round 3');
    expect(form()?.textContent).not.toContain('The round was not started');
    // The daemon replays the first answer by its key.
    d.routes['review.round'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, turn: queued ? 'T1' : 'T2', queued }));
    await click('Send again');
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).toBe(writes[0]?.key);
    expect(statusLine()).toBe(queued ? 'Round 2 was queued.' : 'Round 2 was requested.');
    // Opened again, the form is a new request.
    await click('New round…');
    expect(form()?.textContent).not.toContain('Sends the same request again');
  });
});
