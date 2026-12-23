import { WAITS_FOR_KINDS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  gateWaitsFor,
  reviewsWait,
  waitsFor,
  type WaitsFor,
  type WaitsForFacts,
} from '../../src/domain/waits-for.ts';
import {
  closed,
  facts,
  failing,
  merged,
  MINIMAL,
  project,
  SHA,
  work,
  type Read,
} from './waits-for-fixtures.ts';

const waitingOn = (
  reason: Read['waiting'][number]['reason'],
  reviewers?: readonly string[],
): Read => {
  const gate = failing('review', reason);
  return facts({
    gate,
    waiting: [{ reason, head: SHA, ...(reviewers === undefined ? {} : { reviewers }) }],
  });
};

const ARCHIVED: WaitsFor = {
  kind: 'archived',
  text: 'nothing while the task is archived; unarchive it to resume (operator)',
  actor: 'operator',
};

const HOLD = {
  reason: 'the reporter\nin the ticket',
  since: '2026-01-05T09:00:00.000Z',
  addressee: 'worker',
} as const;

const rows: [string, WaitsForFacts, WaitsFor][] = [
  [
    'the project left the config',
    { project: null },
    { kind: 'config', text: 'the project in config.yaml (operator)', actor: 'operator' },
  ],
  [
    'pr_snapshot_missing',
    { project: project(), archived: false, gate: null },
    { kind: 'board', text: 'the first poll of the linked PR', actor: null },
  ],
  [
    'an archived task, before a missing snapshot',
    { project: project(), archived: true, gate: null },
    ARCHIVED,
  ],
  [
    'an archived task, before work to start',
    facts({ archived: true, column: 'todo', holds: ['work_not_started'], pr: null }),
    ARCHIVED,
  ],
  [
    'github_blind',
    facts({ holds: ['github_blind', 'submit_pending'], work: work({ githubBlind: true }) }),
    { kind: 'github', text: 'GitHub to be readable', actor: null },
  ],
  [
    'submit_pending',
    facts({ holds: ['submit_pending'], pendingSha: SHA }),
    { kind: 'board', text: 'confirmation of submit 0123456', actor: null },
  ],
  [
    'ticket_unconfirmed',
    facts({ holds: ['ticket_unconfirmed'], pr: merged }),
    { kind: 'ticket', text: 'ticket to close', actor: null },
  ],
  [
    'cycle_limit with curator-addressed blocks',
    facts({
      holds: ['cycle_limit'],
      heldBlocks: [
        { id: 'B4', addressee: 'curator' },
        { id: 'B9', addressee: 'operator' },
      ],
      turn: { id: 'T2', column: 'review', addressee: 'orchestrator:review', byOperator: false },
    }),
    { kind: 'answer', text: 'answer to B4, B9 (curator)', actor: 'curator' },
  ],
  [
    'cycle_limit with no held block',
    facts({ holds: ['cycle_limit'] }),
    {
      kind: 'answer',
      text: 'clearing of the cycle-limit or course-check item (operator)',
      actor: 'operator',
    },
  ],
  [
    'an open turn',
    facts({
      holds: ['spur_blind'],
      turn: { id: 'T2', column: 'review', addressee: 'orchestrator:review', byOperator: false },
    }),
    { kind: 'turn', text: 'Review turn T2 (orchestrator:review)', actor: 'orchestrator:review' },
  ],
  [
    'an open turn the operator took over',
    facts({
      turn: { id: 'T2', column: 'review', addressee: 'orchestrator:review', byOperator: true },
    }),
    { kind: 'turn', text: 'Review turn T2 (operator)', actor: 'operator' },
  ],
  [
    'an open turn whose holder waits',
    facts({
      turn: {
        id: 'T4',
        column: 'dev',
        addressee: 'worker',
        byOperator: false,
        wait: { reason: 'CI on\nthe head', wakesAt: '2026-01-05T10:15:30.000Z' },
      },
    }),
    {
      kind: 'turn',
      text: 'Dev turn T4 (worker), waiting until 2026-01-05 10:15 for CI on the head',
      actor: 'worker',
    },
  ],
  [
    "an open hold on its addressee's turn",
    facts({
      holds: ['on_hold'],
      turn: { id: 'T4', column: 'dev', addressee: 'worker', byOperator: false },
      hold: HOLD,
    }),
    {
      kind: 'answer',
      text: 'answer from outside the Board: the reporter in the ticket, on hold since 2026-01-05 09:00 (a human)',
      actor: 'human',
    },
  ],
  [
    'a hold for another role',
    facts({
      holds: ['on_hold'],
      turn: { id: 'T2', column: 'review', addressee: 'orchestrator:review', byOperator: false },
      hold: HOLD,
    }),
    { kind: 'turn', text: 'Review turn T2 (orchestrator:review)', actor: 'orchestrator:review' },
  ],
  [
    'spur_blind',
    facts({ holds: ['spur_blind'] }),
    { kind: 'spur', text: 'Spur to be readable', actor: null },
  ],
  [
    'names the session provider in the spur wait',
    facts({ holds: ['spur_blind'], work: work({ spurBlindSource: 'sessions:provider' }) }),
    { kind: 'spur', text: 'session provider provider to be readable', actor: null },
  ],
  [
    'work_not_started',
    facts({ column: 'todo', holds: ['work_not_started'], pr: null }),
    { kind: 'work', text: 'work to start: an open PR or a live worker', actor: null },
  ],
  [
    'work_not_started after a reopen',
    facts({
      column: 'todo',
      holds: ['work_not_started'],
      pr: null,
      work: work({ reopened: true }),
    }),
    { kind: 'work', text: 'work to start: an open PR (the ticket was reopened)', actor: null },
  ],
  [
    'checks_pending',
    waitingOn('checks_pending'),
    { kind: 'checks', text: 'CI on 01234567', actor: null },
  ],
  [
    'checks_red',
    waitingOn('checks_red'),
    { kind: 'checks', text: 'green checks on 01234567', actor: null },
  ],
  [
    'mergeable_unknown',
    waitingOn('mergeable_unknown'),
    { kind: 'github', text: 'GitHub to compute mergeability on 01234567', actor: null },
  ],
  [
    'comment_history_incomplete',
    waitingOn('comment_history_incomplete'),
    {
      kind: 'board',
      text: 'the board to read the full PR comment history on 01234567',
      actor: null,
    },
  ],
  [
    'merge_state_unknown',
    waitingOn('merge_state_unknown'),
    { kind: 'github', text: 'GitHub to compute the merge state', actor: null },
  ],
  [
    'review_rule_unreadable',
    waitingOn('review_rule_unreadable'),
    {
      kind: 'github',
      text: 'the GitHub review rule for the base branch to be readable',
      actor: null,
    },
  ],
  [
    'awaiting_required_reviewers',
    waitingOn('awaiting_required_reviewers', ['alice', 'acme/core']),
    { kind: 'approval', text: 'review by alice, acme/core (a human)', actor: 'human' },
  ],
  [
    'review_rule_blocked',
    waitingOn('review_rule_blocked'),
    { kind: 'approval', text: 'the GitHub review rule to pass (a human)', actor: 'human' },
  ],
  [
    'changes_requested',
    waitingOn('changes_requested'),
    {
      kind: 'approval',
      text: 'a new review of the requested changes on o/r#7 (a human)',
      actor: 'human',
    },
  ],
  [
    'done',
    facts({ column: 'done', pr: merged }),
    { kind: 'done', text: 'nothing, the task is done', actor: null },
  ],
  [
    'gate ok, next is Done, PR open',
    facts(),
    { kind: 'merge', text: 'merge of o/r#7 (a human)', actor: 'human' },
  ],
  [
    'gate ok, next is Done, no PR',
    facts({ pr: null }),
    {
      kind: 'ticket',
      text: 'ticket to close, with no open PR and no live worker',
      actor: null,
    },
  ],
  [
    'gate ok, next is Done, PR closed',
    facts({ pr: closed }),
    {
      kind: 'ticket',
      text: 'ticket to close, with no open PR and no live worker',
      actor: null,
    },
  ],
  [
    'gate ok, next column forward',
    facts({ column: 'dev' }),
    { kind: 'board', text: 'the next dispatcher pass to move it to review', actor: null },
  ],
  [
    'gate ok, next column forward, no flow',
    facts({ project: project([...MINIMAL, 'product-review']) }),
    { kind: 'board', text: 'the next dispatcher pass to move it to product-review', actor: null },
  ],
  [
    'gate ok, a column outside the task flow',
    facts({ project: project([...MINIMAL, 'product-review']), flow: 'reviews' }),
    { kind: 'merge', text: 'merge of o/r#7 (a human)', actor: 'human' },
  ],
  [
    'Ready to Merge fails on not_merged only',
    facts({
      project: project([...MINIMAL, 'ready-to-merge']),
      column: 'ready-to-merge',
      gate: failing('ready-to-merge', 'not_merged'),
    }),
    { kind: 'merge', text: 'merge of o/r#7 (a human)', actor: 'human' },
  ],
  [
    'External Review fails on not_approved',
    facts({
      project: project([...MINIMAL, 'external-review']),
      column: 'external-review',
      gate: failing('external-review', 'not_approved'),
    }),
    {
      kind: 'approval',
      text: 'approval of o/r#7 by an external reviewer (a human)',
      actor: 'human',
    },
  ],
  [
    'the gate fails at the column',
    facts({ gate: failing('review', 'no_review_on_head') }),
    { kind: 'gate', text: 'Review exit: no_review_on_head', actor: null },
  ],
  [
    'the gate fails left of the column',
    facts({ gate: failing('dev', 'checks_red', 'conflict') }),
    { kind: 'board', text: 'the next dispatcher pass to move it back to dev', actor: null },
  ],
];

describe('waitsFor in plain wording', () => {
  const plain = { plain: true };

  it('names no block of a cycle limit', () => {
    const held = facts({
      holds: ['cycle_limit'],
      heldBlocks: [
        { id: 'B4', addressee: 'curator' },
        { id: 'B9', addressee: 'operator' },
      ],
    });
    expect(waitsFor(held, 'UTC', plain)).toEqual({
      kind: 'answer',
      text: 'answer to the open cycle-limit or course-check question (curator)',
      actor: 'curator',
    });
    expect(waitsFor(held, 'UTC').text).toBe('answer to B4, B9 (curator)');
  });

  it('names no session provider in the spur wait, and keeps Spur', () => {
    const provider = facts({
      holds: ['spur_blind'],
      work: work({ spurBlindSource: 'sessions:provider' }),
    });
    expect(waitsFor(provider, 'UTC', plain)).toEqual({
      kind: 'spur',
      text: 'a session provider to be readable',
      actor: null,
    });
    expect(waitsFor(facts({ holds: ['spur_blind'] }), 'UTC', plain).text).toBe(
      'Spur to be readable',
    );
  });

  it('gives no reason of a hold or of a waiting turn', () => {
    const turn = { id: 'T4', column: 'dev', addressee: 'worker', byOperator: false } as const;
    const held = facts({ holds: ['on_hold'], turn, hold: HOLD });
    expect(waitsFor(held, 'UTC', plain)).toEqual({
      kind: 'answer',
      text: 'answer from outside the Board, on hold since 2026-01-05 09:00 (a human)',
      actor: 'human',
    });
    expect(waitsFor(held, 'UTC').text).toContain('the reporter in the ticket');
    const waits = facts({
      turn: { ...turn, wait: { reason: 'CI on\nthe head', wakesAt: '2026-01-05T10:15:30.000Z' } },
    });
    expect(waitsFor(waits, 'UTC', plain)).toEqual({
      kind: 'turn',
      text: 'Dev turn T4 (worker), waiting until 2026-01-05 10:15',
      actor: 'worker',
    });
    expect(waitsFor(waits, 'UTC').text).toContain('for CI on the head');
  });

  it('changes no other text', () => {
    for (const [name, input] of rows) {
      const text = waitsFor(input, 'UTC').text;
      // Plain wording drops block IDs, reasons and provider names; every other text stays.
      if (/B\d|outside the Board: |waiting until|session provider /.test(text)) continue;
      expect(waitsFor(input, 'UTC', plain).text, name).toBe(text);
    }
  });
});

describe('waitsFor', () => {
  it.each(rows)('%s', (_name, input, expected) => {
    expect(waitsFor(input, 'UTC')).toEqual(expected);
  });

  it('shows the wake time of a waiting holder in the given time zone', () => {
    const turn = {
      id: 'T4',
      column: 'dev' as const,
      addressee: 'worker' as const,
      byOperator: false,
      wait: { reason: 'CI on the head', wakesAt: '2026-01-05T10:15:30.000Z' },
    };
    expect(waitsFor(facts({ turn }), 'Asia/Kolkata').text).toBe(
      'Dev turn T4 (worker), waiting until 2026-01-05 15:45 for CI on the head',
    );
  });

  it('gives a hold with no open turn the same rung as no hold', () => {
    expect(waitsFor(facts({ holds: ['on_hold'], hold: HOLD }), 'UTC')).toEqual(
      waitsFor(facts(), 'UTC'),
    );
  });

  it('gives every kind on some rung', () => {
    expect(new Set(rows.map(([, , expected]) => expected.kind))).toEqual(new Set(WAITS_FOR_KINDS));
  });
});

describe('gateWaitsFor', () => {
  const done = { column: 'done', enabled: true } as const;
  const base = facts();
  const notStarted = facts({ column: 'todo', holds: ['work_not_started'] });
  const noPr = facts({ pr: null });

  it.each([
    ['done, PR open, ticket open', done, base, 'merge of o/r#7, then the ticket to close'],
    [
      'done, PR merged, ticket unconfirmed',
      done,
      facts({ pr: merged, holds: ['ticket_unconfirmed'] }),
      'ticket to close',
    ],
    ['done, no PR', done, noPr, 'ticket to close, with no open PR and no live worker'],
    [
      'the To Do group column the task sits in before work starts',
      { column: 'todo', enabled: true },
      { ...notStarted, pr: null },
      'work to start: an open PR or a live worker',
    ],
    [
      'the To Do group column after a reopen',
      { column: 'todo', enabled: true },
      { ...notStarted, pr: null, work: work({ reopened: true }) },
      'work to start: an open PR (the ticket was reopened)',
    ],
    ['a disabled Done gate', { column: 'done', enabled: false }, base, undefined],
    ['the Done gate of an archived task', done, { ...base, archived: true }, undefined],
    [
      'the To Do group column of an archived task',
      { column: 'todo', enabled: true },
      { ...notStarted, pr: null, archived: true },
      undefined,
    ],
    ['the Done gate of a task in Done', done, facts({ column: 'done' }), undefined],
    ['a gate with conditions', { column: 'review', enabled: true }, base, undefined],
    [
      'a To Do group gate the task is not in',
      { column: 'ready-for-dev', enabled: true },
      { ...notStarted, pr: null },
      undefined,
    ],
  ] as const)('%s', (_name, gate, input, expected) => {
    expect(gateWaitsFor(gate, input)).toBe(expected);
  });
});

describe('a cancelled round', () => {
  const facts = {
    ref: 'o/r#12',
    archived: null,
    column: 'agent-review',
    doneReason: undefined,
    cancelling: 'T4',
    turn: null,
    held: true,
    head: SHA,
    onDevTask: false,
  } as const;
  it('waits for the orchestrator to confirm the stop, but not once the task is done', () => {
    expect(reviewsWait(facts)).toEqual({
      kind: 'turn',
      actor: 'orchestrator:agent-review',
      text: 'turn T4 cancelled, its reviewer to be confirmed stopped (orchestrator:agent-review)',
    });
    expect(reviewsWait({ ...facts, column: 'done', doneReason: 'merged' })).toMatchObject({
      kind: 'done',
    });
  });
});

describe('a skipped reviews task', () => {
  it.each([
    [null, 'done', 'returns it'],
    ['board', 'archived', 'brings the task back'],
  ] as const)('says why it ended and what brings it back (archived %s)', (archived, kind, back) => {
    expect(
      reviewsWait({
        ref: 'o/r#12',
        archived,
        column: 'done',
        doneReason: 'skipped',
        cancelling: null,
        turn: null,
        held: false,
        head: null,
        onDevTask: false,
      }),
    ).toEqual({
      kind,
      actor: null,
      text: `nothing: o/r#12 ended (skipped: trivial change); a new head or a new review request ${back}`,
    });
  });
});
