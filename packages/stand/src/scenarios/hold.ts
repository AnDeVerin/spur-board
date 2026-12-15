// The hold scenarios: the worker holds its own taken Dev turn while it waits for an answer from
// outside the Board. In one the board passes after a day and after a stall window stay quiet but
// for the operator's one hold reminder; in the other the hold watches the ticket for a new comment.
import { randomUUID } from 'node:crypto';
import { begin, flow, ISSUE, REPO, take } from './dispatcher.ts';
import { sendsTo, settledUnless, STAND_SPUR_PROJECTS } from './helpers.ts';
import type { Board, Scenario, ScenarioFakes } from './index.ts';

const HOLD = 'waiting for the reporter to answer in the ticket';
const DAY_MS = 86_400_000;
/** `thresholds.turnStallAfterMs` (600 000 ms) plus a minute. */
const STALL_WINDOW_MS = 600_000 + 60_000;
/** Item summaries of the signals a hold silences. */
const SILENCED = [
  'has no submit or question',
  'worker idle',
  'remains needs_input',
  'needs input (',
  'has waited',
];

/** The silenced signals the board shows for the flow task now, as problem lines. */
async function silencedSignals(board: Board, fakes: ScenarioFakes): Promise<string[]> {
  const { items } = await board.call('operator', 'status.get', {});
  const { blocks } = await board.call('operator', 'task.get', { task: ISSUE });
  const reminders = await sendsTo(fakes, board.roles.worker, 'is still open');
  return [
    ...items
      .filter(
        (item) =>
          SILENCED.some((text) => item.summary.includes(text)) ||
          item.key.startsWith('turn-stall:') ||
          /^health:\d+:.+:needs_input$/.test(item.key),
      )
      .map((item) => `silenced item raised: ${item.key} ${item.summary}`),
    ...blocks
      .filter((block) => block.state === 'open' && block.reason.includes('remains'))
      .map((block) => `stall question opened: ${block.id}`),
    ...reminders.map((message) => `worker reminded: ${message}`),
  ];
}

/** The worker holds its taken Dev turn; a day passes while it waits, then a stall window. */
export const holdOutsideAnswer: Scenario = {
  name: 'hold-outside-answer',
  summary:
    'The worker holds its taken Dev turn for an answer from outside the Board; a day passes with the worker waiting, then 11 minutes in needs_input, and no worker reminder, stall question or idle item comes, while the operator gets one hold reminder. The stand-curator project can release the hold.',
  config: flow({}, [...STAND_SPUR_PROJECTS, { name: 'stand-curator', role: 'curator' }]),
  async seed(board, fakes) {
    const turn = await begin(board, fakes);
    await take(board, 'worker', turn.id);
    await fakes.spur('session', { id: board.roles.curator, state: 'waiting' });
    await fakes.spur('session', { id: board.roles.worker, state: 'waiting' });
    await board.poll();
    const { block } = await board.call(
      'worker',
      'block.hold',
      { task: ISSUE, reason: HOLD },
      randomUUID(),
    );
    // An operator block the hold does not silence: its `block:` item proves a day pass ran.
    const control = await board.call(
      'operator',
      'block.create',
      { task: ISSUE, type: 'external', reason: 'stand control: the day passed while waiting' },
      randomUUID(),
    );
    await board.shiftClock(DAY_MS + 60_000);
    const controlKey = `block:${control.block.id.slice(1)}`;
    await board.until('the day pass ran', 20_000, async () => {
      const { items } = await board.call('operator', 'status.get', {});
      return items.some((item) => item.key === controlKey);
    });
    const afterDay = await silencedSignals(board, fakes);
    if (afterDay.length > 0) throw new Error(`After the day: ${afterDay.join('; ')}`);
    await board.call(
      'operator',
      'block.unblock',
      { block: control.block.id, mode: 'reason', reason: 'stand control done' },
      randomUUID(),
    );
    await fakes.spur('session', { id: board.roles.worker, state: 'needs_input' });
    await board.poll();
    // A poll restarts the observed health clock: the shift alone ticks the board once.
    await board.shiftClock(STALL_WINDOW_MS);
    return {
      tasks: { hold: ISSUE },
      blocks: { hold: block.id },
      sessions: { worker: board.roles.worker, curator: board.roles.curator },
    };
  },
  async settled({ board, fakes, entities }) {
    const hold = entities.blocks?.['hold'];
    const { why, blocks } = await board.call('operator', 'task.get', { task: ISSUE, why: true });
    const { items } = await board.call('operator', 'status.get', {});
    const reminder = `hold:${hold?.slice(1) ?? ''}`;
    return settledUnless([
      ...(items.some((item) => item.key === reminder) ? [] : [`no ${reminder} reminder item`]),
      ...(why?.holds.includes('on_hold') === true ? [] : ['why.holds has no on_hold']),
      ...(why?.hold?.block === hold ? [] : [`why.hold is ${why?.hold?.block ?? 'absent'}`]),
      ...(why?.waitsFor?.kind === 'answer' ? [] : [`waitsFor is ${why?.waitsFor?.kind ?? 'none'}`]),
      ...(blocks.some((entry) => entry.type === 'external' && entry.state === 'open')
        ? ['the control block is still open']
        : []),
      ...(await silencedSignals(board, fakes)),
    ]);
  },
};

const WATCHED_HOLD = 'waiting for the reporter to answer the question in the ticket';
/** The ring a new ticket comment sends when it ends a watched hold. */
const HOLD_COMMENT_RING = 'ended: new comment in the ticket';

/**
 * The worker asks in the ticket, then holds its taken Dev turn with a comment watch. A later
 * comment in issue 1, by any author, ends the hold and rings the worker.
 */
export const holdTicketComment: Scenario = {
  name: 'hold-ticket-comment',
  summary:
    'The worker asks the reporter in issue 1 and holds its taken Dev turn with --watch comment. A label change keeps the hold; a new comment in the issue (fake github issue 1 comment, then poll) ends it and rings the worker, whose turn stays open and taken.',
  config: flow(),
  async seed(board, fakes) {
    const turn = await begin(board, fakes);
    await take(board, 'worker', turn.id);
    await fakes.spur('session', { id: board.roles.worker, state: 'waiting' });
    await board.poll();
    await fakes.github('issue-comment', {
      repo: REPO,
      number: 1,
      author: 'stand-agent',
      body: 'Which colour should the button be?',
    });
    const { block, watch } = await board.call(
      'worker',
      'block.hold',
      { task: ISSUE, reason: WATCHED_HOLD, watch: 'comment' },
      randomUUID(),
    );
    if (watch?.newest?.author !== 'stand-agent')
      throw new Error(`The hold names newest comment ${JSON.stringify(watch?.newest ?? null)}`);
    await board.poll();
    return {
      tasks: { hold: ISSUE },
      blocks: { hold: block.id },
      sessions: { worker: board.roles.worker },
    };
  },
  async settled({ board, fakes, entities }) {
    const hold = entities.blocks?.['hold'];
    const { why, blocks } = await board.call('operator', 'task.get', { task: ISSUE, why: true });
    const open = blocks.some((entry) => entry.id === hold && entry.state === 'open');
    const rung = await sendsTo(fakes, board.roles.worker, HOLD_COMMENT_RING);
    return settledUnless([
      ...(open ? [] : [`hold ${hold ?? 'absent'} is not open`]),
      ...(why?.holds.includes('on_hold') === true ? [] : ['why.holds has no on_hold']),
      ...rung.map((message) => `worker rung before a new comment: ${message}`),
    ]);
  },
};
