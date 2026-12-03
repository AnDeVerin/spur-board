// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deferred,
  envelope,
  failure,
  hello,
  never,
  problem,
  status,
  taskGet,
} from './board-fixtures.ts';
import { container, goOffline, mountEachTest, press, settle } from './board-harness.ts';
import { emulateFocusFixup } from './ds-layers-helpers.ts';
import {
  area,
  button,
  buttons,
  click,
  describedBy,
  dialog,
  escape,
  form,
  group,
  invalidate,
  KEY,
  open,
  said,
  section,
  statusLine,
  tabNames,
  type,
} from './review-task-harness.ts';
import {
  ago,
  LATE,
  openRound,
  OPERATOR,
  report,
  request,
  requestGet,
  REVIEW_URL,
  round,
  roundTurn,
  verdict,
} from './reviews-fixtures.ts';

// The task view of a review request: its shell, its blocks in order, and the two actions.

mountEachTest();
emulateFocusFixup();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the Overview of a request', () => {
  it('has Overview and History before Close, the described column and the time in it', async () => {
    await open();
    expect(tabNames()).toEqual(['Overview', 'History']);
    const tabs = dialog().querySelector('[role="tablist"]');
    const close = dialog().querySelector('[aria-label="Close"]');
    if (!tabs || !close) throw new Error('no tabs or Close');
    expect(tabs.compareDocumentPosition(close)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(said()).toContain('#12 · AUTHOR · 1h');
  });

  it('a dev task keeps Now and History', async () => {
    await open(taskGet(), []);
    expect(tabNames()).toEqual(['Now', 'History']);
    expect(dialog().querySelector('[aria-label="Actions"]')).toBeNull();
    expect(section('Why it is here')).toBeDefined();
  });

  it('shows every block in order, and no dev section', async () => {
    const turn = openRound('T3', {
      wait: { reason: 'a stand', since: ago(5), wakesAt: ago(-20) },
    });
    const entry = round({ turn: 'T3', outcome: null, endedAt: null });
    await open(
      requestGet('agent-review', { cancelling: 'T2' }, { turn, rounds: [entry], submission: null }),
      [request(12, 'agent-review', { row: { turn: roundTurn(KEY) } })],
    );
    const banner = [...dialog().querySelectorAll('[role="status"]')].find((item) =>
      item.textContent.startsWith('Cancelling the round…'),
    );
    const blocks = [
      dialog().querySelector('h2'),
      dialog().querySelector('a[aria-label="Open on GitHub, ex/repo #12"]'),
      banner,
      group(),
      section('Facts'),
      section('Rounds'),
      dialog().querySelector('[aria-label^="waiting:"]'),
      section('Turn'),
      section('Blocks'),
      section('Comments'),
    ].map((block, index) => {
      if (!block) throw new Error(`no block ${String(index)}`);
      return block;
    });
    for (const [index, block] of blocks.slice(1).entries())
      expect(blocks[index]?.compareDocumentPosition(block)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    for (const title of ['Why it is here', 'Approvals', 'Latest submission'])
      expect(section(title)).toBeUndefined();
  });

  it('shows the facts and the rounds with their links', async () => {
    await open(
      requestGet('author', {}, { rounds: [round({ report: report({ note: 'One is open.' }) })] }),
      [request(12, 'author', { review: { round: 1, verdict: verdict('changes_requested') } })],
    );
    expect(section('Facts')?.textContent).toContain('Last verdictchanges requested');
    const item = section('Rounds')?.querySelector('li');
    for (const text of ['Round 1', 'aaaaaaa', '2 blockers: 1 P1, 1 P2 · 3 P3', 'One is open.'])
      expect(item?.textContent).toContain(text);
    const link = item?.querySelector('a');
    expect(link?.textContent).toBe('Review on GitHub');
    expect(link?.getAttribute('href')).toBe(REVIEW_URL);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('warns that the verdict went out before the stop', async () => {
    await open(
      requestGet('yours', OPERATOR, {
        rounds: [round({ outcome: 'cancelled', report: report(LATE) })],
      }),
      [request(12, 'yours')],
    );
    expect(said()).toContain('The verdict went out before the stop');
    expect(said()).toContain('The pull request is still yours.');
  });

  it('a task of another project, with no row: header, link, facts and both actions', async () => {
    await open(requestGet('agent-review', { project: 'b' }), []);
    expect(tabNames()).toEqual(['Overview', 'History']);
    expect(said()).toContain('#12 · AGENT-REVIEW');
    expect(dialog().querySelector('h2')).toBeNull();
    expect(dialog().querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/ex/repo/pull/12',
    );
    expect(section('Facts')?.textContent).toContain('Waits forwaiting: what the task waits for');
    expect(section('Rounds')?.textContent).toContain('No round has started.');
    expect(button('Take over…').disabled).toBe(false);
    await click('New round…');
    expect(form()?.textContent).toContain(
      'Starts round 1 on the current head now, without a re-request. The reviewer posts its verdict to GitHub.',
    );
  });

  it('shows a skeleton for Facts until status.get settles', async () => {
    await open(undefined, undefined, (d) => {
      d.routes['status.get'] = never;
    });
    expect(section('Facts')?.querySelector('[data-skeleton], [aria-hidden="true"]')).not.toBeNull();
    expect(section('Facts')?.textContent).not.toContain('State');
    expect(button('New round…').disabled).toBe(false);
  });
});

describe('a disabled action', () => {
  it('is described by every reason, one block per action before the buttons', async () => {
    await open(requestGet('yours', OPERATOR), [
      request(12, 'yours', {
        row: OPERATOR,
        review: { owner: 'operator', roundRefusals: ['shadow', 'draft'] },
      }),
    ]);
    expect(button('New round…').disabled).toBe(true);
    const reasons = describedBy(button('New round…'));
    expect(reasons).toContain('New round is off: Shadow mode');
    expect(reasons).toContain('Draft: rounds paused.');
    expect(button('Yours').disabled).toBe(true);
    const take = describedBy(button('Yours'));
    expect(take).toBe('Take over is off: This request is already yours.');
    const text = group().textContent;
    expect(text.indexOf('New round is off:')).toBeLessThan(text.indexOf('Take over is off:'));
    expect(text.indexOf('Take over is off:')).toBeLessThan(text.indexOf('New round…'));
    expect(buttons('Approve…')).toEqual([]);
  });

  it('is open in Done for a withdrawn request and off for a merged one', async () => {
    const { d } = await open(requestGet('done', { ...OPERATOR, doneReason: 'request_withdrawn' }), [
      request(12, 'done', { row: { doneReason: 'request_withdrawn' } }),
    ]);
    expect(button('Take over…').disabled).toBe(false);
    expect(button('New round…').disabled).toBe(false);
    d.routes['task.get'] = () =>
      Promise.resolve(
        envelope(requestGet('done', { ...OPERATOR, doneReason: 'merged', cancelling: 'T1' })),
      );
    d.routes['status.get'] = () =>
      Promise.resolve(
        envelope(
          status([
            request(12, 'done', {
              pr: { state: 'merged' },
              row: { doneReason: 'merged', cancelling: 'T1' },
              review: { roundRefusals: ['cancelling', 'pr_ended'] },
            }),
          ]),
        ),
      );
    d.send(hello);
    await settle();
    await invalidate(d);
    expect(said()).toContain('Cancelling the round…');
    for (const label of ['Take over…', 'New round…']) {
      expect(button(label).disabled).toBe(true);
      expect(describedBy(button(label))).toContain('Closed: merged. Nothing to do here.');
    }
  });
});

describe('Take over', () => {
  it('needs a reason, sends once while busy, and shows the cancellation until confirmed', async () => {
    const held = deferred();
    const running = requestGet(
      'agent-review',
      {},
      { turn: openRound('T3'), rounds: [round({ turn: 'T3', outcome: null, endedAt: null })] },
    );
    const { d, writes } = await open(running, [
      request(12, 'agent-review', { row: { turn: roundTurn(KEY) } }),
    ]);
    d.send(hello);
    await settle();
    d.routes['review.take'] = () => held.promise;
    await click('Take over…');
    expect(document.activeElement).toBe(area());
    expect(form()?.textContent).toContain('The running round is cancelled.');
    expect(button('Take over').disabled).toBe(true);
    type('  ');
    expect(button('Take over').disabled).toBe(true);
    type('I review this one.');
    const submit = button('Take over');
    act(() => {
      submit.focus();
      // Two clicks before any render.
      submit.click();
      submit.click();
    });
    await settle();
    const busy = button('Taking over');
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(area().disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(true);
    press(busy, 'click');
    await escape();
    expect(form()).not.toBeNull();
    expect(area().value).toBe('I review this one.');
    expect(writes).toEqual([
      {
        op: 'review.take',
        input: { task: KEY, reason: 'I review this one.' },
        key: expect.any(String) as unknown,
      },
    ]);

    const cancelled = (extra = {}) =>
      requestGet(
        'yours',
        { ...OPERATOR, ...extra },
        { rounds: [round({ turn: 'T3', outcome: 'cancelled', endedAt: ago(0) })] },
      );
    const rows = (row = {}, roundRefusals: string[] = []) =>
      Promise.resolve(
        envelope(
          status([
            request(12, 'yours', {
              row: { ...OPERATOR, ...row },
              review: { owner: 'operator', roundRefusals },
            }),
          ]),
        ),
      );
    d.routes['task.get'] = () => Promise.resolve(envelope(cancelled({ cancelling: 'T3' })));
    d.routes['status.get'] = () => rows({ cancelling: 'T3' }, ['cancelling']);
    held.resolve(envelope({ task: taskGet().task, cancelled: 'T3' }));
    await settle();
    expect(form()).toBeNull();
    expect(statusLine()).toBe('Taken over.');
    expect(said()).toContain('Cancelling the round…You took over at 12:00.');
    expect(section('Rounds')?.textContent).toContain('cancelling the round…');
    // Both openers are off now: focus stays on the actions, never on the page.
    expect(button('Yours').disabled).toBe(true);
    expect(button('New round…').disabled).toBe(true);
    expect(document.activeElement).toBe(group());

    d.routes['task.get'] = () => Promise.resolve(envelope(cancelled()));
    d.routes['status.get'] = () => rows();
    await invalidate(d);
    expect(said()).not.toContain('Cancelling the round…');
    expect(section('Rounds')?.textContent).toContain('cancelled by take-over · no verdict');
    expect(button('New round…').disabled).toBe(false);
  });

  it('a refusal shows its hint, keeps the reason, and the same text keeps its key', async () => {
    const { d, writes } = await open();
    d.routes['review.take'] = () => problem('review_not_allowed', 409, 'Wait for the stop.');
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    expect(form()?.querySelector('[role="alert"]')?.textContent).toBe('Wait for the stop.');
    expect(area().value).toBe('Mine.');
    expect(document.activeElement).toBe(button('Take over'));
    await click('Take over');
    type('Mine, again.');
    expect(form()?.querySelector('[role="alert"]')).toBeNull();
    d.routes['review.take'] = failure;
    await click('Take over');
    expect(form()?.textContent).toContain('The request failed. Send again to retry.');
    const keys = writes.map(({ key }) => key);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    d.routes['review.take'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, cancelled: null }));
    await click('Take over');
    expect(writes[3]?.key).toBe(keys[2]);
    expect(statusLine()).toBe('Taken over.');
  });

  it('refuses a reason that is too long without sending it', async () => {
    const { writes } = await open();
    await click('Take over…');
    type('x'.repeat(20_001));
    await click('Take over');
    expect(form()?.textContent).toContain('Reason must be 20,000 characters or fewer.');
    expect(writes).toEqual([]);
  });

  it('cannot be sent while the board is unavailable; the reason stays', async () => {
    const { d } = await open();
    await click('Take over…');
    type('Mine.');
    await goOffline(d);
    expect(button('Take over').disabled).toBe(true);
    expect(area().value).toBe('Mine.');
    expect(form()?.textContent).toContain('Live updates are lost. Review actions cannot be sent.');
    expect(button('Take over…').disabled).toBe(false);
  });

  it('on a Done request of a dev task says the request stays in Done while that holds', async () => {
    const rows = (...roundRefusals: string[]) => [
      request(12, 'done', { review: { roundRefusals }, row: { doneReason: 'request_withdrawn' } }),
    ];
    const { d } = await open(
      requestGet('done', { doneReason: 'request_withdrawn' }),
      rows('dev_task'),
    );
    d.send(hello);
    await settle();
    await click('Take over…');
    type('Mine.');
    await click('Take over');
    expect(statusLine()).toBe(
      'Taken over. A dev task holds this pull request, so the request stays in Done until it is unlinked there.',
    );
    d.routes['status.get'] = () => Promise.resolve(envelope(status(rows())));
    await invalidate(d);
    expect(statusLine()).toBe('Taken over.');
  });
});

describe('New round', () => {
  it('is a confirmation; the status line says what was asked', async () => {
    const { writes } = await open(requestGet('author', {}, { rounds: [round()] }));
    await click('New round…');
    expect(writes).toEqual([]);
    expect(describedBy(button('Start round 2'))).toBe(
      'Starts round 2 on head aaaaa12 now, without a re-request. The reviewer posts its verdict to GitHub as rev-login.',
    );
    await click('Start round 2');
    expect(writes.map(({ op, input }) => ({ op, input }))).toEqual([
      { op: 'review.round', input: { task: KEY } },
    ]);
    expect(statusLine()).toBe('Round 2 was requested.');
    expect(document.activeElement).toBe(button('New round…'));
    // Opening a form clears the line.
    await click('Take over…');
    expect(statusLine()).toBe('');
  });

  it('during a round says it queues, and that it is queued', async () => {
    const { d } = await open(
      requestGet(
        'agent-review',
        {},
        { turn: openRound('T3'), rounds: [round({ turn: 'T3', outcome: null, endedAt: null })] },
      ),
      [request(12, 'agent-review', { row: { turn: roundTurn(KEY) } })],
    );
    d.routes['review.round'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, turn: 'T3', queued: true }));
    await click('New round…');
    expect(form()?.textContent).toContain('Queues round 2 behind the running one.');
    await click('Queue round 2');
    expect(statusLine()).toBe('Round 2 was queued.');
  });

  it('hands a request the operator owns back; a refusal shows its hint in the form', async () => {
    const { d } = await open(requestGet('yours', OPERATOR), [request(12, 'yours')]);
    d.routes['review.round'] = () => problem('review_not_allowed', 409, 'It is a draft.');
    await click('New round…');
    expect(form()?.textContent).toContain('Hands this pull request back to the agent');
    await click('Hand back and start round 1');
    expect(form()?.querySelector('[role="alert"]')?.textContent).toContain('It is a draft.');
    expect(statusLine()).toBe('');
  });

  it('says what happened when a retry after a refusal succeeds, with the round of that retry', async () => {
    const { d, writes } = await open(requestGet('author'));
    d.send(hello);
    await settle();
    const starts = d.routes['review.round'];
    d.routes['review.round'] = () => problem('review_not_allowed', 409, 'It is a draft.');
    await click('New round…');
    await click('Start round 1');
    expect(form()?.querySelector('[role="alert"]')?.textContent).toContain('It is a draft.');
    d.routes['task.get'] = () =>
      Promise.resolve(envelope(requestGet('author', {}, { rounds: [round()] })));
    await invalidate(d);
    d.routes['review.round'] = starts;
    await click('Start round 2');
    expect(form()).toBeNull();
    expect(statusLine()).toBe('Round 2 was requested.');
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).toBe(writes[0]?.key);
  });

  it('says the round is queued when a retry after a lost reply succeeds', async () => {
    const { d } = await open();
    d.routes['review.round'] = failure;
    await click('New round…');
    await click('Start round 1');
    expect(form()?.textContent).toContain('The request failed. Send again to retry.');
    d.routes['review.round'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, turn: 'T3', queued: true }));
    await click('Start round 1');
    expect(statusLine()).toBe('Round 1 was queued.');
  });

  it('that finds a round already waiting says so', async () => {
    const { d } = await open(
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
    d.routes['review.round'] = () =>
      Promise.resolve(envelope({ task: taskGet().task, turn: 'T9', queued: false }));
    await click('New round…');
    await click('Start round 1');
    expect(statusLine()).toBe('Round 1 was already requested.');
  });
});

describe('Escape and focus', () => {
  it('Escape closes the form first and the view second; focus returns to the opener', async () => {
    await open();
    await click('Take over…');
    await escape({ isComposing: true });
    expect(form()).not.toBeNull();
    await escape();
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(button('Take over…'));
    expect(button('Take over…').getAttribute('aria-expanded')).toBe('false');
    await escape();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(location.search).toBe('?flow=reviews');
  });

  it('works with focus on a tab, and leaves Escape to the view on History', async () => {
    await open();
    await click('New round…');
    const tab = dialog().querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    act(() => {
      tab?.focus();
    });
    await escape();
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(button('New round…'));
    await click('New round…');
    const history = [...dialog().querySelectorAll('[role="tab"]')].at(-1);
    if (!history) throw new Error('no History tab');
    press(history, 'click');
    await settle();
    await escape();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('Cancel returns focus; an opener that turned off hands it to the actions region', async () => {
    const { d } = await open();
    d.send(hello);
    await settle();
    await click('Take over…');
    await click('Cancel');
    expect(document.activeElement).toBe(button('Take over…'));
    await click('Take over…');
    d.routes['task.get'] = () =>
      Promise.resolve(envelope(requestGet('yours', { ...OPERATOR, cancelling: 'T1' })));
    await invalidate(d);
    expect(form()).not.toBeNull();
    await escape();
    expect(form()).toBeNull();
    expect(button('Yours').disabled).toBe(true);
    expect(document.activeElement).toBe(group());
    expect(container().contains(document.activeElement)).toBe(false);
  });

  it('a focused opener that turns off under the stream hands focus to the region', async () => {
    const { d } = await open();
    d.send(hello);
    await settle();
    act(() => {
      button('Take over…').focus();
    });
    d.routes['task.get'] = () => Promise.resolve(envelope(requestGet('yours', OPERATOR)));
    await invalidate(d);
    expect(button('Yours').disabled).toBe(true);
    expect(document.activeElement).toBe(group());
  });
});
