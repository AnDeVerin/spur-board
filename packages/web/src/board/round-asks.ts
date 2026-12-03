// New round requests (`review.round`) whose outcome is not known yet, one per task, kept outside the
// form: it, the task view and the page can go before the answer comes.
import { ProblemError } from '../lib/api.ts';
import { BoardUnavailableError, type createBoardIntent } from './intents.ts';
import type { RoundAnswer } from './review-task-model.ts';
import type { UpdateOptions } from './update.ts';

interface Ask {
  key: string;
  /** The rounds known when it was first sent: an answer naming one of them opened none. */
  known: readonly string[];
  /** A send has no readable answer and nothing since told what became of it. */
  unanswered: boolean;
  pending: Promise<RoundAnswer> | undefined;
  run: () => Promise<RoundAnswer>;
}

const STORED = 'board-round-asks';

/**
 * The codes of the `review.round` handler. It runs after the look-up of the key, so its refusal
 * tells that no earlier send of that key wrote anything; every other code is given before that or
 * tells nothing.
 */
const REFUSED: ReadonlySet<string> = new Set(['not_found', 'task_archived', 'review_not_allowed']);

function parseStored(raw: string | null | undefined): [string, Pick<Ask, 'key' | 'known'>][] {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '{}');
  } catch {
    return [];
  }
  return Object.entries(value ?? {}).flatMap(([task, entry]: [string, unknown]) => {
    if (typeof entry !== 'object' || entry === null || !('key' in entry) || !('known' in entry))
      return [];
    const { key, known } = entry;
    return typeof key === 'string' && Array.isArray(known)
      ? [[task, { key, known: known.filter((turn) => typeof turn === 'string') }]]
      : [];
  });
}

/**
 * One request per task with one key until the daemon answers for it: its answer, or a refusal of
 * the handler. A sent request without that is kept in `session` too, so a reload repeats it with its
 * key; without `session`, or when it throws, only until the page goes.
 */
export function createRoundAsks(
  boardIntent: ReturnType<typeof createBoardIntent>,
  onConfirm: () => void,
  session: UpdateOptions['session'] | undefined,
) {
  const create = (task: string, key: string, known: readonly string[]): Ask => {
    let answer: Omit<RoundAnswer, 'already'> | undefined;
    const intent = boardIntent(
      'review.round',
      { task },
      ({ turn, queued }) => {
        answer = { turn, queued };
        onConfirm();
      },
      key,
    );
    const ask: Ask = {
      key,
      known,
      unanswered: false,
      pending: undefined,
      run: async () => {
        await intent.run();
        if (answer === undefined) throw new Error('A confirmed round request has an answer.');
        return { ...answer, already: ask.known.includes(answer.turn) };
      },
    };
    return ask;
  };
  let loaded: Map<string, Ask> | undefined;
  // Read at the first use: a page that opens no review request touches no storage for it.
  const asks = () => {
    if (loaded !== undefined) return loaded;
    let raw: string | null | undefined;
    try {
      raw = session?.().getItem(STORED);
    } catch {
      raw = undefined;
    }
    loaded = new Map(
      parseStored(raw).map(([task, { key, known }]) => [
        task,
        Object.assign(create(task, key, known), { unanswered: true }),
      ]),
    );
    return loaded;
  };
  const save = () => {
    const open = [...asks()].filter(([, ask]) => ask.unanswered || ask.pending !== undefined);
    const value = Object.fromEntries(open.map(([task, { key, known }]) => [task, { key, known }]));
    try {
      session?.().setItem(STORED, JSON.stringify(value));
    } catch {
      // The request is kept until the page goes.
    }
  };
  return {
    get: (task: string): Pick<Ask, 'unanswered' | 'pending'> | undefined => asks().get(task),
    /** Send the task's request, again with its key while its outcome is open, or join its send. */
    send(task: string, known: readonly string[]): Promise<RoundAnswer> {
      const ask = asks().get(task) ?? create(task, crypto.randomUUID(), known);
      if (ask.pending !== undefined) return ask.pending;
      asks().set(task, ask);
      if (!ask.unanswered) ask.known = known;
      ask.pending = ask.run().then(
        (answer) => {
          asks().delete(task);
          save();
          return answer;
        },
        (cause: unknown) => {
          ask.pending = undefined;
          // `unexpected` (HTTP 500) leaves open what was written. Another refusal, or a send the
          // board never made, says nothing about an earlier send.
          if (cause instanceof ProblemError) {
            if (cause.code === 'unexpected') ask.unanswered = true;
            else if (REFUSED.has(cause.code)) ask.unanswered = false;
          } else if (!(cause instanceof BoardUnavailableError)) ask.unanswered = true;
          save();
          throw cause;
        },
      );
      // Before the answer: the page can go while the send runs.
      save();
      return ask.pending;
    },
    /** The request was taken over, which ends every round asked for before: the next is a new one. */
    end(task: string) {
      if (asks().delete(task)) save();
    },
    /** The form is closed: the next request is a new one, unless this one's outcome is open. */
    close(task: string) {
      const ask = asks().get(task);
      if (ask?.unanswered === false && ask.pending === undefined) asks().delete(task);
    },
  };
}
