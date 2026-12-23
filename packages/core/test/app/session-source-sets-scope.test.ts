import { describe, expect, it } from 'vitest';
import {
  boardConfig,
  DEMO,
  prFacts,
  REMOTE,
  twoSources,
  type Board,
} from '../support/two-sources.ts';

// A read's set also holds the sources the board-wide read used to cover for it: the sessions
// linked to the task, the Spur fallback of a set with no listed project, and the session that
// held a cancelled turn. Each case runs with the provider readable and with it blind.

const PROVIDER = 'sessions:provider';
/** A provider session the task links by hand before the provider ever listed it. */
const UNSEEN = 'provider-9';

async function linkUnseen(board: Board, key: string): Promise<void> {
  const task = await board.task(key);
  await board.store.db
    .insertInto('link')
    .values({
      task_id: task.id,
      entity: 'session',
      session_id: UNSEEN,
      role: 'worker',
      source: 'manual',
      created_at: board.at(),
    })
    .execute();
}

/** Both projects' tasks in To Do, with complete polls of every source. */
async function started(board: Board): Promise<void> {
  await board.ticket(DEMO);
  await board.github('demo');
  await board.ticket(REMOTE);
  await board.github('remote');
  await board.sessions('spur', []);
  await board.sessions(PROVIDER, []);
}

/** A complete provider poll, unless the case keeps the provider blind. */
const providerPoll = (board: Board, blind: boolean) =>
  blind ? Promise.resolve() : board.sessions(PROVIDER, []);

interface Case {
  name: string;
  options?: Parameters<typeof boardConfig>[0];
  run: (board: Board, blind: boolean) => Promise<unknown>;
  readable: unknown;
  blind: unknown;
}

const CASES: Case[] = [
  {
    name: 'the Done gate of a Spur task waits for the source of a session linked to it',
    run: async (board, blind) => {
      await started(board);
      await linkUnseen(board, DEMO);
      if (blind) await board.blind(PROVIDER);
      await board.ticket(DEMO, 'closed');
      await board.github('demo');
      await board.sessions('spur', []);
      await providerPoll(board, blind);
      await board.tick();
      return (await board.task(DEMO)).column;
    },
    readable: 'done',
    blind: 'todo',
  },
  {
    name: 'the out-of-filter archive waits for the source of a session linked to the task',
    run: async (board, blind) => {
      await started(board);
      await linkUnseen(board, DEMO);
      if (blind) await board.blind(PROVIDER);
      await board.ticket(DEMO, 'open', false);
      await board.sessions('spur', []);
      await board.github('demo');
      await providerPoll(board, blind);
      await board.ticket(DEMO, 'open', false);
      return (await board.task(DEMO)).membership;
    },
    readable: 'archived',
    blind: 'active',
  },
  {
    name: "a cancelled review turn's alert waits for the source of the session that held it",
    options: { reviews: true },
    run: async (board, blind) => {
      await started(board);
      await board.github('demo', [
        prFacts('o/r', 12, DEMO, {
          author: 'teammate',
          ticketKeys: [],
          foundBy: 'review',
          reviewRequests: [{ kind: 'user', id: 'agent-bot', asCodeOwner: false }],
          requestEvents: [
            { type: 'requested', reviewer: { kind: 'user', id: 'agent-bot' }, at: board.at() },
          ],
          ownReviews: [],
        }),
      ]);
      const review = await board.store.db
        .selectFrom('task')
        .selectAll()
        .where('flow', '=', 'reviews')
        .executeTakeFirstOrThrow();
      await board.store.db
        .insertInto('turn')
        .values({
          task_id: review.id,
          column: review.column,
          epoch: review.column_epoch,
          seq: 1,
          role: 'orchestrator:agent-review',
          reason: 'Review the round.',
          handed: '[]',
          acked_by: 'agent:far/provider-1',
          acked_at: board.at(),
          closed_at: board.at(),
          closed_reason: 'cancelled',
          created_at: board.at(),
        })
        .execute();
      if (blind) await board.blind(PROVIDER);
      board.wait(board.config.projects[0]?.flows?.reviews?.cancelAfterMs ?? 0);
      await board.github('demo', []);
      await board.sessions('spur', []);
      await providerPoll(board, blind);
      await board.tick();
      return (await board.items())
        .map(({ item_key }) => item_key.split(':')[0])
        .filter((key) => key === 'review-cancel');
    },
    readable: ['review-cancel'],
    blind: [],
  },
  {
    name: "Spur's recovery opens the deferred Dev turn of a project with no worker project",
    // `remote` lists only a provider curator, so its worker set falls back to Spur.
    options: { remoteCurator: true },
    run: async (board, blind) => {
      await started(board);
      await board.blind('spur');
      await board.github('remote', [prFacts('o/x', 3, REMOTE)]);
      await board.tick();
      const deferred = await board.openTurn(REMOTE);
      // `blind` here keeps the provider blind too: Spur's recovery still opens the turn.
      if (blind) await board.blind(PROVIDER);
      await board.recover('spur');
      return [deferred, (await board.openTurn(REMOTE))?.column];
    },
    readable: [null, 'dev'],
    blind: [null, 'dev'],
  },
];

describe('a set holds the linked, fallback and holder sources', () => {
  it.each(
    CASES.flatMap((read) => [false, true].map((providerBlind) => ({ ...read, providerBlind }))),
  )('$name (provider blind: $providerBlind)', async (read) => {
    const board = twoSources(
      boardConfig({ sources: [{ name: 'provider' }], remote: 'provider', ...read.options }),
    );
    expect(await read.run(board, read.providerBlind)).toEqual(
      read.providerBlind ? read.blind : read.readable,
    );
  });
});
