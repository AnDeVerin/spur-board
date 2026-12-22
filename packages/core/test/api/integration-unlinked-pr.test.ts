import { INTEGRATION_HISTORY_KINDS, type EventKind, type PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createObservationCore, createQuery, type Store } from '../../src/index.ts';
import { emit } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  DEV_KEY,
  FOREIGN_SOURCE,
  HEAD,
  integrationApp,
  integrationConfig as config,
  seededStore,
  SHARED_PR,
  valueOf,
} from '../support/integration.ts';

// Projects `a` and `b` share pull request o/shared#7. The operator unlinks it from the dev task of
// `a` while `b` still polls it: the journal of the task keeps getting its events.

const NEW_HEAD = 'e'.repeat(40);
const UNLINKED = 'o/shared#7';
const LINKED = 'o/own#6';
const PR_KINDS = [
  'head_moved',
  'checks_changed',
  'mergeable_changed',
  'pr_state_changed',
  'review_submitted',
  'review_requested',
  'external_round',
] as const satisfies readonly EventKind[];

const TURN_KINDS = ['turn_opened', 'turn_taken', 'turn_closed'];
const listed = ({ kind }: { kind: string }) =>
  (INTEGRATION_HISTORY_KINDS as readonly string[]).includes(kind);

interface History {
  events: { at: string; kind: string; summary: string }[];
}

async function board() {
  const store = await seededStore();
  await approvedToken(store);
  const { call, clock, registry } = integrationApp(store);
  const query = createQuery({ store, clock, config });
  const integration = async () =>
    (valueOf(await call('task.history', { task: DEV_KEY })) as History).events;
  const operator = async () =>
    ((await query(registry['task.history'], { task: DEV_KEY }, 'operator')) as History).events;
  const moves = async () =>
    (
      valueOf(await call('task.get', { task: DEV_KEY, why: true })) as {
        why: { moves: { reason: string; pr?: string }[] };
      }
    ).why.moves;
  const core = createObservationCore({ store, config, clock });
  /** A poll of the pull request by project `b`. */
  const pollOther = (patch: Partial<PrFacts>) => {
    const observedAt = new Date(clock.now()).toISOString();
    return core.observe(FOREIGN_SOURCE, {
      batch: {
        source: FOREIGN_SOURCE,
        observedAt,
        complete: false,
        items: [{ kind: 'pr', facts: { ...SHARED_PR, ...patch } }],
        entities: [],
      },
      effectiveComplete: false,
      state: { gone: [] },
      outcomes: [],
    });
  };
  return { store, integration, operator, moves, pollOther };
}

const setBanned = (store: Store, banned: 0 | 1, repo = 'o/shared') =>
  scanTransaction(store, config, (trx) =>
    trx.updateTable('link').set({ banned, repo }).where('id', '=', 1).execute(),
  );

/** One event of each pull request kind about `repo`#`pr`, at `at`. */
async function journalPr(store: Store, repo: string, pr: number, at: string) {
  const change = { repo, pr, from: 'old', to: 'new' };
  const reviewer = 'approver-login';
  await scanTransaction(store, config, async (trx) => {
    await emit(trx, 'head_moved', 'a', 1, at, { ...change, to: HEAD });
    await emit(trx, 'checks_changed', 'a', 1, at, { ...change, to: '[[],[]]', sha: HEAD });
    await emit(trx, 'mergeable_changed', 'a', 1, at, change);
    await emit(trx, 'pr_state_changed', 'a', 1, at, change);
    await emit(trx, 'review_submitted', 'a', 1, at, { repo, pr, reviewer, state: 'approved' });
    await emit(trx, 'review_requested', 'a', 1, at, { repo, pr, reviewer });
    await emit(trx, 'external_round', 'a', 1, at, { repo, pr, reviewer, head: HEAD });
  });
}

describe('history of an unlinked pull request', () => {
  it('leaves out its events, old and new, until it is linked again', async () => {
    const { store, integration, operator, pollOther } = await board();
    // A second pull request, still linked; its events name the repository in other letters.
    await scanTransaction(store, config, (trx) =>
      trx
        .insertInto('link')
        .values({
          ...sampleRows.link,
          id: 11,
          task_id: 1,
          repo: 'o/own',
          number: 6,
          pr_state: 'conflict',
        })
        .execute(),
    );
    await journalPr(store, 'O/Own', 6, '2026-11-04T07:10:00.000Z');
    await journalPr(store, 'o/shared', 7, '2026-11-04T07:20:00.000Z');
    const before = await integration();
    const named = (events: History['events'], pr: string) =>
      events.filter(({ summary }) => summary.toLowerCase().includes(pr));
    const kindsOf = (events: History['events']) => new Set(events.map(({ kind }) => kind));
    expect(kindsOf(named(before, UNLINKED))).toEqual(new Set(PR_KINDS));
    expect(kindsOf(named(before, LINKED))).toEqual(new Set(PR_KINDS));

    await setBanned(store, 1);
    await pollOther({
      headSha: NEW_HEAD,
      checks: [{ name: 'unit', state: 'failure', completedAt: '2026-11-04T07:55:00.000Z' }],
      reviews: [
        {
          reviewer: 'late-reviewer',
          state: 'changes_requested',
          commitSha: NEW_HEAD,
          submittedAt: '2026-11-04T07:56:00.000Z',
        },
      ],
    });
    const all = await operator();
    const NEW = [
      `New head ${NEW_HEAD.slice(0, 7)} on o/shared#7`,
      'Checks on o/shared#7: 1 failed: unit',
      'Review by late-reviewer on o/shared#7: changes_requested',
    ];
    const summaries = (events: History['events']) => events.map(({ summary }) => summary);
    expect(summaries(all)).toEqual(expect.arrayContaining(summaries(named(before, UNLINKED))));
    expect(summaries(all)).toEqual(expect.arrayContaining(NEW));

    const after = await integration();
    expect(named(after, UNLINKED)).toEqual([]);
    // Everything else stays: the linked pull request, and the turns and moves of the task.
    expect(after).toEqual(before.filter((event) => !named(before, UNLINKED).includes(event)));
    expect(kindsOf(after)).toEqual(new Set([...PR_KINDS, 'task_moved', ...TURN_KINDS]));
    expect(await operator()).toEqual(all);

    // Linked again, under other letters.
    await setBanned(store, 0, 'O/Shared');
    const again = await integration();
    expect(summaries(named(again, UNLINKED))).toEqual(
      summaries(named(await operator(), UNLINKED).filter(listed)),
    );
    expect(summaries(again)).toEqual(expect.arrayContaining(NEW));

    // Without any link row it is not linked either.
    await scanTransaction(store, config, (trx) =>
      trx.deleteFrom('link').where('id', '=', 1).execute(),
    );
    expect(await integration()).toEqual(after);
  });

  it('keeps a merged move without naming the unlinked pull request', async () => {
    const { store, integration, operator, moves } = await board();
    await scanTransaction(store, config, (trx) =>
      emit(trx, 'task_moved', 'a', 1, '2026-11-04T07:30:00.000Z', {
        from: 'dev',
        to: 'done',
        reason: 'merged',
        repo: 'o/shared',
        pr: 7,
      }),
    );
    const last = async () => (await integration()).at(-1)?.summary;
    expect(await last()).toBe('Moved dev → done: merged (PR o/shared#7)');
    expect((await moves()).at(-1)).toMatchObject({ reason: 'merged', pr: UNLINKED });
    await setBanned(store, 1);
    expect(await last()).toBe('Moved dev → done: merged');
    expect((await moves()).at(-1)).toMatchObject({ reason: 'merged' });
    expect((await moves()).at(-1)).not.toHaveProperty('pr');
    expect((await operator()).at(-1)?.summary).toBe('Moved dev → done: merged (PR o/shared#7)');
  });

  it('leaves out a pull request event that does not say which one it is about', async () => {
    const { store, integration, operator } = await board();
    const before = await integration();
    await scanTransaction(store, config, async (trx) => {
      for (const kind of PR_KINDS)
        await trx
          .insertInto('event')
          .values({
            ...sampleRows.event,
            id: undefined,
            kind,
            project: 'a',
            task_id: 1,
            at: '2026-11-04T07:30:00.000Z',
            payload: JSON.stringify({ repo: 'o/shared' }),
          })
          .execute();
    });
    expect((await operator()).map(({ kind }) => kind)).toEqual(
      expect.arrayContaining([...PR_KINDS]),
    );
    expect(await integration()).toEqual(before);
  });
});
