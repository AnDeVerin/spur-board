// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, envelope, failure, hello, problem, status, taskGet } from './board-fixtures.ts';
import { mountEachTest, press, settle } from './board-harness.ts';
import { emulateFocusFixup } from './ds-layers-helpers.ts';
import {
  area,
  button,
  click,
  describedBy,
  escape,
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

  it.each([
    ['Take over', 'review.take', 'Take over…', 'Take over'] as const,
    ['New round', 'review.round', 'New round…', 'Start round 1'] as const,
  ])(
    '%s: off while the send runs, then the send fails: focus stays in the actions',
    async (_name, op, opener, submit) => {
      const { d } = await open();
      d.send(hello);
      await settle();
      const held = deferred();
      d.routes[op] = () => held.promise;
      await click(opener);
      if (op === 'review.take') type('Mine.');
      await click(submit);
      d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('done', MERGED)));
      d.routes['status.get'] = () =>
        Promise.resolve(
          envelope(
            status([request(12, 'done', { row: MERGED, review: { roundRefusals: ['pr_ended'] } })]),
          ),
        );
      await invalidate(d);
      held.resolve(await problem('review_not_allowed', 409));
      await settle();
      expect(button(submit).disabled).toBe(true);
      expect(form()?.textContent).toContain('Closed: merged. Nothing to do here.');
      expect(document.activeElement).toBe(group());
    },
  );
});

// A round nobody took yet is the one asked for: the form says so and sends nothing.
describe('New round on a round that already waits', () => {
  it('on a round that already waits only says so: it sends nothing', async () => {
    const { d, writes } = await open(
      requestGet(
        'agent-review',
        {},
        {
          turn: openRound('T9', { taken: null }),
          rounds: [round({ turn: 'T9', outcome: null, endedAt: null })],
        },
      ),
      [request(12, 'agent-review')],
    );
    d.send(hello);
    await settle();
    await click('New round…');
    const submit = button('Round 1 already waits');
    expect(submit.disabled).toBe(true);
    expect(describedBy(submit)).toBe(
      'Round 1 already waits for the reviewer; there is nothing to send.',
    );
    // Enter in the form, and a click on the disabled button.
    const shown = form();
    if (shown) press(shown, 'submit', { cancelable: true });
    press(submit, 'click');
    await settle();
    expect(writes).toEqual([]);
    expect(statusLine()).toBe('');
    expect(document.activeElement).toBe(button('New round…'));
    await escape();
    expect(form()).toBeNull();
    await click('New round…');
    await click('Cancel');
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(button('New round…'));
  });

  it('a form whose round turns out to wait stops offering it; focus stays in the actions', async () => {
    const { d, writes } = await open(requestGet('agent-review', {}, { rounds: [round()] }), [
      request(12, 'agent-review'),
    ]);
    d.send(hello);
    await settle();
    await click('New round…');
    act(() => {
      button('Start round 2').focus();
    });
    const waits = {
      turn: openRound('T2', { taken: null }),
      rounds: [round(), round({ number: 2, turn: 'T2', outcome: null, endedAt: null })],
    };
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('agent-review', {}, waits)));
    await invalidate(d);
    expect(button('Round 2 already waits').disabled).toBe(true);
    expect(document.activeElement).toBe(group());
    const shown = form();
    if (shown) press(shown, 'submit', { cancelable: true });
    await settle();
    expect(writes).toEqual([]);
  });
});

// A request opened by its link while another project is chosen has no status row.
describe('a request with no row', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a draft', {}],
    [
      'a running round',
      { turn: openRound('T1'), rounds: [round({ outcome: null, endedAt: null })] },
    ],
    ['nothing in the way', { rounds: [round()] }],
  ])('%s: New round is off with why, Take over is open', async (_name, extra) => {
    const { d, writes } = await open(requestGet('agent-review', {}, extra), []);
    d.send(hello);
    await settle();
    expect(button('New round…').disabled).toBe(true);
    expect(describedBy(button('New round…'))).toContain(
      "The board has not read whether a round can start. Open the request from its project's board.",
    );
    expect(button('Take over…').disabled).toBe(false);
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    expect(writes.map(({ op }) => op)).toEqual(['review.take']);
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

  // Every code the web route, the command layer and the two review handlers answer with. Only a
  // handler runs after the look-up of the key, so only its refusal tells that the first send wrote
  // nothing.
  it.each<[string, number, boolean]>([
    ['starting', 503, true],
    ['stopping', 503, true],
    ['identity_unavailable', 503, true],
    ['version_mismatch', 409, true],
    ['idempotency_key_mismatch', 409, true],
    ['forbidden', 403, true],
    ['usage', 400, true],
    ['wrong_id_kind', 400, true],
    ['unexpected', 500, true],
    ['not_found', 404, false],
    ['task_archived', 409, false],
    ['review_not_allowed', 409, false],
  ])('then %s (%i): still the same request: %s', async (code, http, same) => {
    const { d, writes } = await open(requestGet('agent-review', {}, { rounds: [first()] }), [
      request(12, 'agent-review'),
    ]);
    d.send(hello);
    await settle();
    await click('New round…');
    // With no lost reply before it, only `unexpected` leaves the outcome open.
    d.routes['review.round'] = () => problem(code, http);
    await click('Start round 2');
    expect(form()?.textContent.includes('The round was not started')).toBe(code !== 'unexpected');
    d.routes['review.round'] = failure;
    await click(code === 'unexpected' ? 'Send again' : 'Start round 2');
    d.routes['review.round'] = () => problem(code, http, 'What the daemon says.');
    await click('Send again');
    expect(form()?.textContent).toContain('What the daemon says.');
    const later = { ...taken('T2'), rounds: [first(), second(OPEN)] };
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('agent-review', {}, later)));
    await invalidate(d);
    expect(form()?.textContent.includes('Sends the same request again')).toBe(same);
    expect(form()?.textContent.includes('The round may have been started')).toBe(same);
    expect(form()?.textContent.includes('The round was not started')).toBe(!same);
    if (!same) return;
    expect(form()?.textContent).not.toContain('round 3');
    d.routes['review.round'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, turn: 'T2', queued: false }));
    await click('Send again');
    expect(new Set(writes.map(({ key }) => key)).size).toBe(1);
    expect(statusLine()).toBe('Round 2 was requested.');
  });
});
