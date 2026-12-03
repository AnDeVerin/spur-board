// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, envelope, failure, hello, problem, taskGet } from './board-fixtures.ts';
import { mountEachTest, settle } from './board-harness.ts';
import { memorySession } from './board-update-fixtures.ts';
import {
  button,
  click,
  escape,
  form,
  group,
  invalidate,
  KEY,
  open,
  statusLine,
  type,
} from './review-task-harness.ts';
import { openRound, request, requestGet, round } from './reviews-fixtures.ts';

// A New round request with no answer, while the operator leaves its form and comes back.

mountEachTest();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const OTHER = 'ex/repo#13';
const OPEN = { outcome: null, endedAt: null };
const first = (extra = {}) => round({ turn: 'T1', ...extra });
const second = (extra = {}) => round({ number: 2, turn: 'T2', ...extra });
const RUNS_1 = { turn: openRound('T1'), rounds: [first(OPEN)] };

/** The address of the open task, as a link or the Back button changes it. */
const visit = async (task: string | null) => {
  act(() => {
    history.pushState(
      null,
      '',
      task === null ? '/?flow=reviews' : `/?flow=reviews&open=${encodeURIComponent(task)}`,
    );
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await settle();
};

/** Request #12 with round 1, opened on a daemon that also has #13. */
async function start(before: Record<string, unknown>) {
  const session = memorySession();
  const opened = await open(
    requestGet('agent-review', {}, before),
    [request(12, 'agent-review'), request(13, 'agent-review')],
    undefined,
    { version: '1', session: session.session, reload: () => undefined },
  );
  const { d } = opened;
  let now = before;
  d.routes['task.get'] = (input) =>
    Promise.resolve(
      envelope(
        input['task'] === OTHER
          ? requestGet('agent-review', { key: OTHER }, { links: [] })
          : requestGet('agent-review', {}, now),
      ),
    );
  d.send(hello);
  await settle();
  return {
    ...opened,
    session,
    becomes: async (later: Record<string, unknown>) => {
      now = later;
      await invalidate(d);
    },
  };
}
type Started = Awaited<ReturnType<typeof start>>;

const answer = (turn: string, queued: boolean) => () =>
  Promise.resolve(envelope({ task: taskGet().task, turn, queued }));

const WAYS: Record<string, (started: Started) => Promise<void>> = {
  Cancel: () => click('Cancel'),
  Escape: () => escape(),
  'the New round button': () => click('New round…'),
  'the Take over form': async () => {
    await click('Take over…');
    await click('Cancel');
  },
  'the History tab': async () => {
    await click('Cancel');
    const tab = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(
        (item) => item.textContent === name,
      );
    act(() => tab('History')?.click());
    await settle();
    act(() => tab('Overview')?.click());
    await settle();
  },
  'the closed view': async () => {
    await visit(null);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await visit(KEY);
  },
  'another task': async () => {
    await visit(OTHER);
    await click('New round…');
    expect(form()?.textContent).not.toContain('Sends the same request again');
    await visit(KEY);
  },
  'a page reload': ({ reload }) => reload(),
};
const STATES: Record<string, { queued: boolean; later: Record<string, unknown> }> = {
  'queued behind round 1': { queued: true, later: RUNS_1 },
  waiting: {
    queued: false,
    later: { turn: openRound('T2', { taken: null }), rounds: [first(), second(OPEN)] },
  },
  running: { queued: true, later: { turn: openRound('T2'), rounds: [first(), second(OPEN)] } },
  finished: { queued: true, later: { rounds: [first(), second()] } },
};

describe('New round with no answer', () => {
  it.each(
    Object.keys(WAYS).flatMap((way) => Object.keys(STATES).map((state) => [way, state] as const)),
  )('left by %s, round 2 %s: the same request is offered and sent', async (way, state) => {
    const { queued, later } = STATES[state] ?? { queued: false, later: {} };
    const started = await start(queued ? RUNS_1 : { rounds: [first()] });
    const { d, writes, becomes } = started;
    d.routes['review.round'] = failure;
    await click('New round…');
    await click(queued ? 'Queue round 2' : 'Start round 2');
    await WAYS[way]?.(started);
    // The re-read may come after the form is back: the form must not depend on it.
    if (form() === null) await click('New round…');
    const offered = () => {
      expect(form()?.textContent).toContain('The round may have been started');
      expect(form()?.textContent).toContain('Sends the same request again');
      expect(form()?.textContent).not.toMatch(/(Queue|Start) round/);
    };
    offered();
    await becomes(later);
    offered();
    d.routes['review.round'] = answer(queued ? 'T1' : 'T2', queued);
    await click('Send again');
    expect(writes.map(({ input }) => input)).toEqual([{ task: KEY }, { task: KEY }]);
    expect(writes[1]?.key).toBe(writes[0]?.key);
    expect(statusLine()).toBe(queued ? 'Round 2 was queued.' : 'Round 2 was requested.');
    // Answered: the next one is a new request, after a reload too.
    await started.reload();
    await click('New round…');
    expect(form()?.textContent).not.toContain('Sends the same request again');
  });

  it('a refusal of the handler ends it; the next request has its own key', async () => {
    const { d, writes, reload } = await start({ rounds: [first()] });
    d.routes['review.round'] = failure;
    await click('New round…');
    await click('Start round 2');
    d.routes['review.round'] = () => problem('review_not_allowed', 409, 'It is a draft.');
    await click('Send again');
    expect(button('Start round 2').disabled).toBe(false);
    await click('Cancel');
    await click('New round…');
    await click('Start round 2');
    expect(writes[1]?.key).toBe(writes[0]?.key);
    expect(writes[2]?.key).not.toBe(writes[0]?.key);
    await reload();
    await click('New round…');
    expect(form()?.textContent).not.toContain('Sends the same request again');
  });

  it('a confirmed take-over ends it, as it ends the round; a refused one does not', async () => {
    const { d, writes, reload } = await start({ rounds: [first()] });
    d.routes['review.round'] = failure;
    await click('New round…');
    await click('Start round 2');
    const takes = d.routes['review.take'];
    d.routes['review.take'] = () => problem('starting', 503);
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    await click('New round…');
    expect(button('Send again').disabled).toBe(false);
    d.routes['review.take'] = takes;
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    await reload();
    await click('New round…');
    await click('Start round 2');
    const keys = writes.filter(({ op }) => op === 'review.round').map(({ key }) => key);
    expect(new Set(keys).size).toBe(2);
  });

  it('two tasks keep a request each', async () => {
    const { d, writes } = await start({ rounds: [first()] });
    d.routes['review.round'] = failure;
    await click('New round…');
    await click('Start round 2');
    await visit(OTHER);
    await click('New round…');
    await click('Start round 1');
    await visit(KEY);
    await click('New round…');
    await click('Send again');
    await visit(OTHER);
    await click('New round…');
    await click('Send again');
    const keys = writes.map(({ key }) => key);
    expect(keys[2]).toBe(keys[0]);
    expect(keys[3]).toBe(keys[1]);
    expect(keys[1]).not.toBe(keys[0]);
    expect(writes.map(({ input }) => input)).toEqual(
      [KEY, OTHER, KEY, OTHER].map((task) => ({ task })),
    );
  });

  it('a view opened again while the send runs shows it and its answer', async () => {
    const { d, writes } = await start({ rounds: [first(), second()] });
    const held = deferred();
    d.routes['review.round'] = () => held.promise;
    await click('New round…');
    await click('Start round 3');
    await visit(null);
    await visit(KEY);
    expect(button('Starting').getAttribute('aria-busy')).toBe('true');
    expect(button('Cancel').disabled).toBe(true);
    held.resolve(envelope({ task: taskGet().task, turn: 'T2', queued: true }));
    await settle();
    expect(form()).toBeNull();
    expect(statusLine()).toBe('Round 3 was queued.');
    expect(writes).toHaveLength(1);
  });

  it('a reload while the send runs, and a session storage that throws', async () => {
    const { d, writes, reload, session } = await start({ rounds: [first()] });
    d.routes['review.round'] = () => new Promise<Response>(() => undefined);
    await click('New round…');
    await click('Start round 2');
    await reload();
    await click('New round…');
    d.routes['review.round'] = failure;
    await click('Send again');
    expect(writes[1]?.key).toBe(writes[0]?.key);
    session.fails.getter = true;
    await click('Cancel');
    await click('New round…');
    await click('Send again');
    expect(writes[2]?.key).toBe(writes[0]?.key);
    expect(group().textContent).toContain('The round may have been started');
    // The note stays about the same request while it is sent.
    d.routes['review.round'] = () => new Promise<Response>(() => undefined);
    await click('Send again');
    expect(button('Starting').getAttribute('aria-busy')).toBe('true');
    expect(form()?.textContent).toContain('Sends the same request again');
    expect(form()?.textContent).not.toContain('The round may have been started');
  });
});
