import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  EVENT_KINDS,
  EVENT_VERSION,
  type EventKind,
  type JournalEvent,
  type PrFacts,
  type SessionFacts,
  type TicketFacts,
  eventPayloadSchemas,
  parseEvent,
} from '../src/index.ts';

const base = {
  id: 'evt-1',
  at: '2026-01-05T09:30:00.000Z',
  project: 'web',
  taskId: 'PROJ-1',
  actor: 'agent',
  actorRef: { project: 'web-worker', session: 'sess-1' },
  requestId: 'req-1',
  v: EVENT_VERSION,
} as const;

const pr = { repo: 'example-org/web', pr: 7 };
const prFacts: PrFacts = {
  repo: pr.repo,
  number: pr.pr,
  url: 'https://github.com/example-org/web/pull/7',
  title: 'PROJ-1 Work',
  author: 'octocat',
  headSha: 'a'.repeat(40),
  headBranch: 'PROJ-1-work',
  state: 'open',
  draft: false,
  mergeable: 'unknown',
  mergeState: 'unknown',
  requiredChecks: [],
  checks: [],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [],
  ticketKeys: ['PROJ-1'],
  updatedAt: base.at,
};
const ticketFacts: TicketFacts = {
  trackerId: 'web',
  id: '10001',
  key: 'PROJ-1',
  title: 'Work',
  status: 'To Do',
  assignee: null,
  sprint: null,
  labels: [],
  inFilter: true,
  url: 'https://example.test/browse/PROJ-1',
  updatedAt: base.at,
};
const sessionFacts: SessionFacts = {
  id: 'sess-1',
  spurProject: 'web-worker',
  branch: null,
  pr: null,
  links: {},
  lifecycle: 'running',
  health: 'working',
  healthSince: base.at,
  lastActivityAt: null,
  endedAt: null,
  endReason: null,
};

// A kind missing here is a compile error.
const samples: { [K in EventKind]: Extract<JournalEvent, { kind: K }> } = {
  head_moved: { ...base, kind: 'head_moved', payload: { ...pr, from: 'abc1', to: 'def2' } },
  pr_facts_changed: { ...base, kind: 'pr_facts_changed', payload: { facts: prFacts } },
  checks_changed: {
    ...base,
    kind: 'checks_changed',
    payload: { ...pr, sha: 'def2', from: null, to: 'success' },
  },
  review_submitted: {
    ...base,
    kind: 'review_submitted',
    payload: { ...pr, reviewer: 'octocat', state: 'approved' },
  },
  review_requested: { ...base, kind: 'review_requested', payload: { ...pr, reviewer: 'octocat' } },
  mergeable_changed: {
    ...base,
    kind: 'mergeable_changed',
    payload: { ...pr, from: 'clean', to: 'dirty' },
  },
  pr_state_changed: {
    ...base,
    kind: 'pr_state_changed',
    payload: { ...pr, from: 'open', to: 'merged' },
  },
  ticket_status_changed: {
    ...base,
    kind: 'ticket_status_changed',
    payload: { from: 'To Do', to: 'In Progress' },
  },
  ticket_facts_changed: { ...base, kind: 'ticket_facts_changed', payload: { facts: ticketFacts } },
  session_state_changed: {
    ...base,
    kind: 'session_state_changed',
    payload: { session: 'sess-1', from: 'running', to: 'ended', endReason: 'complete' },
  },
  session_facts_changed: {
    ...base,
    kind: 'session_facts_changed',
    payload: { facts: sessionFacts },
  },
  spur_unknown_state: {
    ...base,
    kind: 'spur_unknown_state',
    payload: { kind: 'unknown_state', value: 'future-state' },
  },
  link_added: {
    ...base,
    kind: 'link_added',
    payload: { entity: 'pr', ...pr, state: 'active', source: 'branch' },
  },
  link_removed: {
    ...base,
    kind: 'link_removed',
    payload: { entity: 'session', session: 'sess-1' },
  },
  task_added: { ...base, kind: 'task_added', payload: { column: 'todo' } },
  task_archived: { ...base, kind: 'task_archived', payload: { reason: 'done' } },
  task_submitted: {
    ...base,
    kind: 'task_submitted',
    payload: { turn: 'T1', column: 'review', sha: 'a'.repeat(40) },
  },
  task_moved: {
    ...base,
    kind: 'task_moved',
    payload: { from: 'review', to: 'dev', turn: 'T1', block: 'B1' },
  },
  task_shadow_moved: {
    ...base,
    kind: 'task_shadow_moved',
    payload: {
      from: 'review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['checks_red'],
      courseCheck: true,
    },
  },
  task_manually_moved: {
    ...base,
    kind: 'task_manually_moved',
    payload: { from: 'todo', to: 'triage', reason: '  Ready\nfor triage  ' },
  },
  task_mirror_moved: {
    ...base,
    kind: 'task_mirror_moved',
    payload: { from: 'todo', to: 'ready-for-dev', source: 'github-project:web:example-org/3' },
  },
  task_reordered: {
    ...base,
    kind: 'task_reordered',
    payload: { column: 'ready-for-dev', from: 3, to: 1 },
  },
  external_round: {
    ...base,
    kind: 'external_round',
    payload: { ...pr, head: 'def2', reviewer: 'octocat' },
  },
  task_corrected: {
    ...base,
    kind: 'task_corrected',
    payload: { from: 'done', to: 'dev', reason: 'Merged the wrong pull request.', shadow: false },
  },
  dispatcher_mode_changed: {
    ...base,
    kind: 'dispatcher_mode_changed',
    payload: { from: 'shadow', to: 'on', flow: 'reviews' },
  },
  turn_opened: {
    ...base,
    kind: 'turn_opened',
    payload: { turn: 'T4', column: 'review', addressee: 'orchestrator:review', reason: 'Review' },
  },
  turn_taken: { ...base, kind: 'turn_taken', payload: { turn: 'T4', taker: 'agent:rev/rev-1' } },
  turn_closed: { ...base, kind: 'turn_closed', payload: { turn: 'T4', outcome: 'submitted' } },
  turn_wait_started: {
    ...base,
    kind: 'turn_wait_started',
    payload: { turn: 'T4', reason: 'free test stand', until: '2026-01-05T10:00:00.000Z', waits: 1 },
  },
  turn_wait_ended: {
    ...base,
    kind: 'turn_wait_ended',
    payload: { turn: 'T4', outcome: 'woken', waitedMs: 1_800_000, waits: 1 },
  },
  review_reported: {
    ...base,
    kind: 'review_reported',
    payload: { turn: 'T4', sha: 'def2', verdict: 'approve', p1: 0, p2: 0, p3: 1, late: false },
  },
  review_taken_over: { ...base, kind: 'review_taken_over', payload: { reason: 'mine' } },
  review_round_requested: { ...base, kind: 'review_round_requested', payload: { queued: true } },
  review_cancel_confirmed: { ...base, kind: 'review_cancel_confirmed', payload: { turn: 'T4' } },
  block_opened: {
    ...base,
    kind: 'block_opened',
    payload: { block: 'blk-1', type: 'needs_input', addressee: 'orchestrator:qa' },
  },
  block_escalated: {
    ...base,
    kind: 'block_escalated',
    payload: { block: 'blk-1', from: 'curator', to: 'operator', reason: 'unanswered' },
  },
  block_unblocked: {
    ...base,
    kind: 'block_unblocked',
    payload: { block: 'blk-1', outcome: 'reason', reason: 'not needed after all' },
  },
  comment_added: {
    ...base,
    kind: 'comment_added',
    payload: { comment: 'cmt-2', addressee: 'worker', forwardedFrom: 'cmt-1' },
  },
  comment_edited: {
    ...base,
    kind: 'comment_edited',
    payload: { comment: 'cmt-1', revision: 2, clarification: true },
  },
  comment_deleted: { ...base, kind: 'comment_deleted', payload: { comment: 'cmt-1' } },
  comment_acked: { ...base, kind: 'comment_acked', payload: { comment: 'cmt-1' } },
  doorbell_rung: {
    ...base,
    kind: 'doorbell_rung',
    payload: { doorbell: 'door-1', addressee: 'operator', attempt: 2 },
  },
  doorbell_read: { ...base, kind: 'doorbell_read', payload: { doorbell: 'door-1' } },
  doorbell_undelivered: {
    ...base,
    kind: 'doorbell_undelivered',
    payload: { doorbell: 'door-1', reason: 'session gone' },
  },
  inbound_failed: {
    ...base,
    kind: 'inbound_failed',
    payload: { gateway: 'slack', reason: 'bad signature' },
  },
  inbound_skipped: {
    ...base,
    kind: 'inbound_skipped',
    payload: { gateway: 'slack', reason: 'Unknown board conversation.' },
  },
  from_you_raised: { ...base, kind: 'from_you_raised', payload: { item: 'item-1' } },
  from_you_cleared: { ...base, kind: 'from_you_cleared', payload: { item: 'item-1' } },
  flag_raised: { ...base, kind: 'flag_raised', payload: { flag: 'stale', session: 'sess-1' } },
  flag_cleared: { ...base, kind: 'flag_cleared', payload: { flag: 'stale' } },
  operation_denied: {
    ...base,
    kind: 'operation_denied',
    payload: { operation: 'archive', reason: 'task has an open block' },
  },
  token_requested: { ...base, kind: 'token_requested', payload: { name: 'desk' } },
  token_approved: { ...base, kind: 'token_approved', payload: { name: 'desk' } },
  token_denied: { ...base, kind: 'token_denied', payload: { name: 'desk' } },
  token_expired: { ...base, kind: 'token_expired', payload: { name: 'desk' } },
  token_revoked: { ...base, kind: 'token_revoked', payload: { name: 'desk' } },
};

describe('event kinds', () => {
  it('has a payload schema for each of the 56 kinds', () => {
    expect(EVENT_KINDS).toHaveLength(56);
    expect(Object.keys(eventPayloadSchemas).sort()).toEqual([...EVENT_KINDS].sort());
  });

  it.each(EVENT_KINDS)('converts the %s payload to JSON Schema in output mode', (kind) => {
    expect(() => z.toJSONSchema(eventPayloadSchemas[kind], { io: 'output' })).not.toThrow();
  });
});

describe('parseEvent', () => {
  it('accepts a manual ticket link and a reason while retaining older link events', () => {
    expect(parseEvent(samples.link_added).status).toBe('ok');
    expect(
      parseEvent({
        ...base,
        kind: 'link_added',
        payload: {
          entity: 'ticket',
          ticket: 'PROJ-456',
          source: 'manual',
          reason: 'Related work.',
        },
      }).status,
    ).toBe('ok');
    expect(
      parseEvent({
        ...base,
        kind: 'link_removed',
        payload: { entity: 'ticket', ticket: 'PROJ-456', reason: 'No longer related.' },
      }).status,
    ).toBe('ok');
  });

  it('accepts a dispatcher move reason and a turnless submit while retaining older lines', () => {
    expect(
      parseEvent({
        ...base,
        kind: 'task_moved',
        payload: { from: 'dev', to: 'review', reason: 'gate_passed' },
      }).status,
    ).toBe('ok');
    expect(
      parseEvent({
        ...base,
        kind: 'task_moved',
        payload: { from: 'review', to: 'dev', reason: 'gate_broken', gate: ['conflict'] },
      }).status,
    ).toBe('ok');
    const returned = { from: 'review', to: 'dev', turn: 'T4', block: 'B14' };
    expect(
      parseEvent({ ...base, kind: 'task_moved', payload: { ...returned, findings: 3 } }).status,
    ).toBe('ok');
    expect(
      parseEvent({ ...base, kind: 'task_moved', payload: { ...returned, findings: -1 } }).status,
    ).toBe('invalid');
    expect(
      parseEvent({
        ...base,
        kind: 'task_submitted',
        payload: { column: 'dev', sha: 'a'.repeat(40) },
      }).status,
    ).toBe('ok');
    expect(
      parseEvent({
        ...base,
        kind: 'task_submitted',
        payload: { turn: 'T5', column: 'done', reason: 'x' },
      }).status,
    ).toBe('ok');
    expect(parseEvent(samples.task_moved).status).toBe('ok');
    expect(parseEvent(samples.task_submitted).status).toBe('ok');
    expect(
      parseEvent({
        ...samples.task_submitted,
        payload: { ...samples.task_submitted.payload, confirmedByPoll: true },
      }).status,
    ).toBe('ok');
    expect(
      parseEvent({
        ...samples.task_submitted,
        payload: { ...samples.task_submitted.payload, confirmedByPoll: false },
      }).status,
    ).toBe('invalid');
    expect(
      parseEvent({
        ...samples.task_submitted,
        payload: { ...samples.task_submitted.payload, pending: true },
      }).status,
    ).toBe('ok');
    expect(
      parseEvent({
        ...samples.task_submitted,
        payload: { ...samples.task_submitted.payload, pending: false },
      }).status,
    ).toBe('invalid');
    expect(
      parseEvent({
        ...base,
        kind: 'task_shadow_moved',
        payload: { from: 'dev', to: 'review', reason: 'sideways' },
      }).status,
    ).toBe('invalid');
  });

  it.each(['task_moved', 'task_shadow_moved'] as const)(
    'accepts ticket completion and legacy reasons in %s',
    (kind) => {
      for (const reason of ['ticket_done_no_pr', 'merged', 'ticket_reopened']) {
        expect(
          parseEvent({
            ...samples[kind],
            payload: { from: 'todo', to: 'done', reason },
          }).status,
        ).toBe('ok');
      }
      expect(parseEvent(samples[kind]).status).toBe('ok');
    },
  );

  it('accepts an optional rule on a raised operator item', () => {
    const event = {
      ...samples.from_you_raised,
      payload: { item: 'I1', rule: '@secretlint/secretlint-rule-slack' },
    };
    expect(parseEvent(event)).toEqual({ status: 'ok', event });
    expect(parseEvent(samples.from_you_raised)).toEqual({
      status: 'ok',
      event: samples.from_you_raised,
    });
  });

  it.each(EVENT_KINDS)('round-trips a %s event through JSON', (kind) => {
    const sample = samples[kind];
    expect(parseEvent(JSON.parse(JSON.stringify(sample)))).toEqual({
      status: 'ok',
      event: sample,
    });
  });

  it('skips an unknown kind without throwing', () => {
    const raw = { ...base, kind: 'future_kind', payload: { anything: true } };
    expect(() => parseEvent(raw)).not.toThrow();
    expect(parseEvent(raw)).toEqual({ status: 'skipped', kind: 'future_kind' });
  });

  it('rejects a payload that does not match its kind, with a payload path', () => {
    const result = parseEvent({ ...samples.head_moved, payload: {} });
    expect(result.status).toBe('invalid');
    if (result.status !== 'invalid') return;
    expect(result.error.issues.map((issue) => issue.path[0])).toContain('payload');
    expect(z.prettifyError(result.error)).toContain('→ at payload.repo');
  });

  it.each(EVENT_KINDS)('keeps unknown payload fields of %s', (kind) => {
    const event = { ...samples[kind], payload: { ...samples[kind].payload, addedLater: 1 } };
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual({ status: 'ok', event });
  });

  it('reads a dispatcher_mode_changed line without a flow, written before flows', () => {
    const event = { ...samples.dispatcher_mode_changed, payload: { from: 'shadow', to: 'on' } };
    expect(parseEvent(event)).toEqual({ status: 'ok', event });
  });

  it('reads the reviews task_added and link_added payloads', () => {
    const requestedFrom = { kind: 'user', id: 'agent-bot' };
    for (const [kind, payload] of [
      ['task_added', { column: 'agent-review', ...pr, foundBy: 'review', requestedFrom }],
      ['task_added', { column: 'agent-review', ...pr, reopened: true }],
      ['link_added', { entity: 'pr', ...pr, state: 'active', source: 'review' }],
    ] as const)
      expect(parseEvent({ ...base, kind, payload }).status).toBe('ok');
  });

  it('rejects a dispatcher_mode_changed flow outside the flows, with its path', () => {
    const result = parseEvent({
      ...samples.dispatcher_mode_changed,
      payload: { from: 'shadow', to: 'on', flow: 'ops' },
    });
    expect(result.status).toBe('invalid');
    if (result.status !== 'invalid') return;
    expect(z.prettifyError(result.error)).toContain('→ at payload.flow');
  });

  it('rejects an envelope with a non-UTC timestamp', () => {
    expect(parseEvent({ ...samples.head_moved, at: '2026-01-05T09:30:00+01:00' }).status).toBe(
      'invalid',
    );
  });
});

describe('actor', () => {
  const { actorRef, ...withoutRef } = samples.head_moved;

  it('rejects an agent event without actorRef, with its path', () => {
    const result = parseEvent(withoutRef);
    expect(result.status).toBe('invalid');
    if (result.status !== 'invalid') return;
    expect(z.prettifyError(result.error)).toContain('actorRef is required when actor is agent');
    expect(z.prettifyError(result.error)).toContain('→ at actorRef');
  });

  it.each(['operator', 'system'] as const)('parses a %s event without actorRef', (actor) => {
    const event = { ...withoutRef, actor };
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual({ status: 'ok', event });
  });

  it.each(['operator', 'system'] as const)('rejects a %s event with actorRef', (actor) => {
    const result = parseEvent({ ...withoutRef, actor, actorRef });
    expect(result.status).toBe('invalid');
    if (result.status !== 'invalid') return;
    expect(z.prettifyError(result.error)).toContain('→ at actorRef');
  });

  it.each([
    [{ project: 'a/b', session: 'sess-1' }, 'actorRef.project'],
    [{ project: 'web', session: 'b/c' }, 'actorRef.session'],
    [{ project: '', session: 'sess-1' }, 'actorRef.project'],
  ])('rejects actorRef %j, at %s', (ref, path) => {
    const result = parseEvent({ ...samples.head_moved, actorRef: ref });
    expect(result.status).toBe('invalid');
    if (result.status !== 'invalid') return;
    expect(z.prettifyError(result.error)).toContain(`→ at ${path}`);
  });

  it('parses an actorRef with real spur project and session names', () => {
    const event = { ...samples.head_moved, actorRef: { project: 'sb', session: 'sb-6949' } };
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual({ status: 'ok', event });
  });

  it('parses an event without requestId', () => {
    const result = parseEvent(
      JSON.parse(JSON.stringify({ ...samples.head_moved, requestId: undefined })),
    );
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && Object.keys(result.event)).not.toContain('requestId');
  });
});

describe('addressee role', () => {
  const opened = samples.block_opened.payload;

  it.each(['orchestrator:Foo', 'orchestrator:QA'])('rejects %s', (addressee) => {
    const result = eventPayloadSchemas.block_opened.safeParse({ ...opened, addressee });
    expect(result.success).toBe(false);
  });

  it('accepts an orchestrator of a board column id', () => {
    const result = eventPayloadSchemas.block_opened.safeParse({
      ...opened,
      addressee: 'orchestrator:ready-to-merge',
    });
    expect(result.success).toBe(true);
  });
});
