import type { PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { markTaskChanged } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import {
  BASE,
  boardConfig,
  DEMO,
  session,
  twoSources,
  type Board,
  type BoardOptions,
} from '../support/two-sources.ts';

// Each read the part 2 review named, plus the task change time, gives the Spur project `demo`
// the result it gets with Spur alone, whatever an extra source no `demo` session project uses
// does: poll hourly, report a complete poll ahead of the board clock, or go blind.

interface Case {
  name: string;
  source: { name: string; intervalMs: number };
  /** Its state before the read: an old complete poll, one ahead of the clock, or blind. */
  state: 'old' | 'ahead' | 'blind';
  /** `remote`'s worker project takes its sessions from it. */
  assigned: boolean;
}

const CASES: Case[] = [
  {
    name: 'an unused hourly source',
    source: { name: 'idle', intervalMs: 3_600_000 },
    state: 'old',
    assigned: false,
  },
  {
    name: 'an unused fast source with a complete poll ahead of the clock',
    source: { name: 'fast', intervalMs: 1_000 },
    state: 'ahead',
    assigned: false,
  },
  {
    name: 'an unused blind source',
    source: { name: 'down', intervalMs: 60_000 },
    state: 'blind',
    assigned: false,
  },
  {
    name: 'a blind source of another project',
    source: { name: 'down', intervalMs: 60_000 },
    state: 'blind',
    assigned: true,
  },
];

/** Puts the case's source in its state in two steps; with Spur alone, the clock moves alike. */
async function prime(board: Board, extra: Case | undefined): Promise<void> {
  if (extra === undefined) {
    board.wait(2_000);
    return;
  }
  const source = `sessions:${extra.source.name}`;
  if (extra.state === 'ahead') {
    board.wait(2_000);
    const ahead = new Date(board.now() + 60_000).toISOString();
    await board.store.db
      .insertInto('source_state')
      .values({
        source,
        last_complete_at: ahead,
        observed_at: ahead,
        blind_reason: null,
        cursor: null,
        blind_message: null,
        budget_remaining: null,
        budget_limit: null,
        budget_reset_at: null,
        default_branch: null,
        failure_code: null,
      })
      .execute();
    board.core.completeSince.set(source, ahead);
    return;
  }
  await board.sessions(source, []);
  if (extra.state === 'blind') await board.blind(source);
  else board.wait(1_000);
}

const worker = (patch: Parameters<typeof session>[3] = {}) =>
  session('worker-1', 'worker', DEMO, patch);

/** The task on the board in To Do with no PR: complete tracker, GitHub and Spur polls. */
async function started(board: Board, sessions = [worker()]) {
  await board.ticket(DEMO);
  await board.github('demo');
  await board.sessions('spur', sessions);
}

const reviewPr: PrFacts = {
  repo: 'o/r',
  number: 12,
  url: 'https://github.com/o/r/pull/12',
  title: 'A teammate change',
  author: 'teammate',
  headSha: 'a'.repeat(40),
  headBranch: 'teammate-change',
  state: 'open',
  draft: false,
  mergeable: 'mergeable',
  mergeState: 'clean',
  requiredChecks: [],
  checks: [],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [{ kind: 'user', id: 'agent-bot', asCodeOwner: false }],
  requestEvents: [
    {
      type: 'requested',
      reviewer: { kind: 'user', id: 'agent-bot' },
      at: '2026-11-04T07:00:00.000Z',
    },
  ],
  ownReviews: [],
  ticketKeys: [],
  foundBy: 'review',
  updatedAt: '2026-11-04T07:00:00.000Z',
  feedback: [],
  feedbackComplete: true,
};

interface Read {
  name: string;
  options?: BoardOptions;
  run: (board: Board) => Promise<unknown>;
  /** The result with Spur alone. */
  baseline: unknown;
}

const READS: Read[] = [
  {
    name: 'the Done gate closes a done ticket with no PR and no live worker',
    run: async (board) => {
      await started(board, []);
      await board.ticket(DEMO, 'closed');
      await board.github('demo');
      await board.sessions('spur', []);
      await board.tick();
      return (await board.task(DEMO)).column;
    },
    baseline: 'done',
  },
  {
    name: 'a live worker with no PR starts work and gets a Dev turn',
    run: async (board) => {
      await started(board);
      await board.tick();
      const turn = await board.openTurn(DEMO);
      return [(await board.task(DEMO)).column, turn?.column, turn?.role];
    },
    baseline: ['dev', 'dev', 'worker'],
  },
  {
    name: 'a working recipient and a queued ring hold the next ring',
    run: async (board) => {
      await started(board, [worker({ health: 'working' })]);
      await board.tick();
      await board.ring();
      const held = board.sent.length;
      await board.sessions('spur', [worker()]);
      await board.ring();
      const rung = board.sent.length;
      const ring = await board.store.db
        .selectFrom('notification')
        .select('id')
        .where('kind', '=', 'turn')
        .executeTakeFirstOrThrow();
      await board.sessions('spur', [worker({ queuedRings: [{ notification: ring.id, ring: 1 }] })]);
      board.wait(130_000);
      await board.ring();
      return [held, rung, board.sent.length];
    },
    baseline: [0, 1, 1],
  },
  {
    name: 'the reviews flow raises review-wait once its sources read past the wait',
    options: { reviews: true },
    run: async (board) => {
      await board.ticket(DEMO);
      await board.sessions('spur', []);
      await board.github('demo', [reviewPr]);
      board.wait(900_000);
      await board.github('demo', [reviewPr]);
      await board.sessions('spur', []);
      await board.tick();
      return (await board.items())
        .map((item) => item.item_key.split(':')[0])
        .filter((key) => key === 'review-wait');
    },
    baseline: ['review-wait'],
  },
  {
    name: 'the out-of-filter archive runs once its sources are complete',
    run: async (board) => {
      await started(board, []);
      await board.ticket(DEMO, 'open', false);
      await board.sessions('spur', []);
      await board.github('demo');
      await board.ticket(DEMO, 'open', false);
      const task = await board.task(DEMO);
      return [task.membership, task.archive_reason];
    },
    baseline: ['archived', 'out_of_filter'],
  },
  {
    name: 'turn stall raises an item for a needs_input executor',
    run: async (board) => {
      await started(board);
      await board.tick();
      const stuck = worker({ health: 'needs_input', healthSince: board.at() });
      for (let minute = 0; minute < 11; minute++) {
        board.wait(60_000);
        await board.sessions('spur', [stuck]);
      }
      await board.tick();
      return (await board.items())
        .map((item) => item.item_key.split(':').slice(0, 4).join(':'))
        .filter((key) => key.startsWith('turn-stall:'));
    },
    baseline: ['turn-stall:1:worker-1:needs_input'],
  },
  {
    name: 'a task change dates the task by the board clock',
    run: async (board) => {
      await started(board, []);
      const task = await board.task(DEMO);
      board.wait(1_000);
      await scanTransaction(
        board.store,
        board.config,
        (trx) => markTaskChanged(trx, task.id, board.at()),
        { now: board.now },
      );
      return (await board.task(DEMO)).last_change_at;
    },
    baseline: new Date(BASE + 6_000).toISOString(),
  },
];

describe('the reads of a Spur project ignore sources it does not use', () => {
  it.each(READS)('$name with Spur alone', async (read) => {
    const board = twoSources(boardConfig(read.options));
    await prime(board, undefined);
    expect(await read.run(board)).toEqual(read.baseline);
  });

  describe.each(CASES)('with $name', (extra) => {
    it.each(READS)('$name', async (read) => {
      const board = twoSources(
        boardConfig({
          ...read.options,
          sources: [extra.source],
          ...(extra.assigned ? { remote: extra.source.name } : {}),
        }),
      );
      await prime(board, extra);
      expect(await read.run(board)).toEqual(read.baseline);
    });
  });
});
