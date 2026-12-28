import { describe, expect, it } from 'vitest';
import { dispatch, dispatchHolds } from '../../src/domain/dispatch.ts';
import { evaluateGate, HOLD_ONLY, type TaskGateFacts } from '../../src/domain/gates.ts';
import { gateWaitsFor, waitsFor } from '../../src/domain/waits-for.ts';
import { facts, project, SHA, type Read } from './waits-for-fixtures.ts';

describe('the ladder follows dispatch()', () => {
  type Input = Parameters<typeof dispatch>[0];
  const NEXT = 'the next dispatcher pass to move it to done';
  const FRESH = 'fresh polls of Spur and every GitHub repository since the last change';
  const REVIEW_TURN = 'Review turn T2 (orchestrator:review)';
  const PROVIDER = 'sessions:provider';
  const PROVIDER_FRESH = 'fresh polls of session provider provider since the last change';
  const GITHUB_FRESH = 'fresh polls of every GitHub repository since the last change';
  /** A worker set of `waited` sources not yet fresh, the first of them the one Spur's hold names. */
  const waitingOn = (...waited: string[]) => ({
    waitedSources: waited,
    ...(waited[0] === undefined ? {} : { spurBlindSource: waited[0] }),
  });
  const reviewed = (state: 'open' | 'closed' | 'merged'): NonNullable<TaskGateFacts['pr']> => ({
    repo: 'o/r',
    state,
    draft: false,
    mergeable: 'mergeable',
    headSha: SHA,
    requiredChecks: [{ name: 'ci', state: 'success', completedAt: null }],
    checks: [{ name: 'ci', state: 'success', completedAt: null }],
  });
  /** A task in Review of the minimal board, Review run by `rev`, with `changes` over it. */
  function input(
    changes: Partial<Omit<Input, 'facts'>> & {
      pr?: TaskGateFacts['pr'];
      marks?: TaskGateFacts['marks'];
    },
  ): Input {
    const { pr = reviewed('open'), marks = [], ...rest } = changes;
    const base = project();
    return {
      column: 'review',
      project: {
        ...base,
        columns: base.columns.map((c) => (c.id === 'review' ? { ...c, orchestrator: 'rev' } : c)),
      },
      facts: {
        pr,
        externalReviewApproved: false,
        commentHistory: 'complete',
        unhandledExternalComments: 0,
        unresolvedThreads: 0,
        marks: [{ kind: 'submit', column: 'dev', headSha: SHA }, ...marks],
      },
      reopened: false,
      ticketDone: true,
      hasOpenLinkedPr: pr?.state === 'open',
      allGithubReposReady: true,
      spurReady: true,
      openPr: pr?.state === 'open',
      githubBlind: false,
      spurBlind: false,
      liveWorker: false,
      cycleHeld: false,
      submitPending: false,
      submitFailed: false,
      turn: { visit: 'none', open: false, operatorUntaken: false, headMoved: false },
      ...rest,
    };
  }
  const reviewTurn = {
    turn: { visit: 'unclosed', open: true, operatorUntaken: false, headMoved: false },
  } as const;
  /**
   * Review submitted on the head, then CI rerun: checks pending, the ticket closed, the PR open and
   * the worker live. The Review visit is closed by its submit.
   */
  const ciRerun = input({
    pr: {
      ...reviewed('open'),
      requiredChecks: [{ name: 'ci', state: 'pending', completedAt: null }],
    },
    marks: [{ kind: 'submit', column: 'review', headSha: SHA }],
    turn: { visit: 'submitted', open: false, operatorUntaken: false, headMoved: false },
    liveWorker: true,
  });
  /** The ladder's facts as `why()` reads them from the same dispatcher input. */
  const ladder = (state: Input): Read => {
    const gate = evaluateGate(state.column, state.facts, state.project);
    return facts({
      project: state.project,
      column: state.column,
      gate,
      // The hold-only facts `why()` lists in `waiting`.
      waiting: gate.ok
        ? []
        : gate.reasons
            .filter((reason) => HOLD_ONLY.has(reason))
            .map((reason) => ({ reason, head: SHA })),
      holds: dispatchHolds(state),
      pendingSha: state.submitPending ? SHA : undefined,
      pr: state.facts.pr === null ? null : { repo: 'o/r', number: 7, state: state.facts.pr.state },
      work: state,
      turn:
        state.turn.visit === 'unclosed'
          ? { id: 'T2', column: state.column, addressee: 'orchestrator:review', byOperator: false }
          : null,
    });
  };

  it.each([
    [
      'GitHub blind after a recorded merge, ticket done',
      input({ ...reviewTurn, pr: reviewed('merged'), githubBlind: true }),
      'GitHub to be readable',
      'GitHub to be readable',
    ],
    [
      'a pending submit after a merge, ticket done',
      input({ ...reviewTurn, pr: reviewed('merged'), submitPending: true }),
      'confirmation of submit 0123456',
      'confirmation of submit 0123456',
    ],
    [
      'Review turn, ticket done, PR open, worker live',
      input({ ...reviewTurn, liveWorker: true }),
      REVIEW_TURN,
      'merge of o/r#7',
    ],
    [
      'Review turn, ticket done, PR open, no worker',
      input(reviewTurn),
      REVIEW_TURN,
      'merge of o/r#7 or close it unmerged',
    ],
    [
      'Review turn, PR merged, ticket done',
      input({ ...reviewTurn, pr: reviewed('merged') }),
      NEXT,
      NEXT,
    ],
    [
      'Review turn, PR merged, ticket open',
      input({ ...reviewTurn, pr: reviewed('merged'), ticketDone: false }),
      NEXT,
      NEXT,
    ],
    [
      'Review submitted, CI rerun, ticket done, PR open, worker live',
      ciRerun,
      'CI on 01234567',
      'merge of o/r#7',
    ],
    [
      'ticket done, PR closed, another linked PR open',
      input({ pr: reviewed('closed'), hasOpenLinkedPr: true }),
      'an open linked PR to merge or close',
      'an open linked PR to merge or close',
    ],
    [
      'ticket done, no PR, worker live',
      input({ pr: null, liveWorker: true }),
      'the worker session to end, with no open PR',
      'the worker session to end, with no open PR',
    ],
    [
      'ticket done, no PR, Spur blind',
      input({ pr: null, spurBlind: true }),
      'Spur to be readable',
      FRESH,
    ],
    [
      'ticket done, no PR, GitHub polls stale',
      input({ pr: null, allGithubReposReady: false }),
      FRESH,
      FRESH,
    ],
    [
      'ticket done, no PR, Spur polls stale',
      input({ pr: null, spurReady: false }),
      'Spur to be readable',
      FRESH,
    ],
    ['ticket done, no PR, polls fresh', input({ pr: null }), NEXT, NEXT],
    [
      'ticket done, no PR, the provider blind',
      input({ pr: null, spurBlind: true, ...waitingOn(PROVIDER) }),
      'session provider provider to be readable',
      PROVIDER_FRESH,
    ],
    [
      'ticket done, no PR, the provider polls stale',
      input({ pr: null, spurReady: false, ...waitingOn(PROVIDER) }),
      'session provider provider to be readable',
      PROVIDER_FRESH,
    ],
    [
      'ticket done, no PR, the provider fresh, GitHub polls stale',
      input({ pr: null, allGithubReposReady: false, ...waitingOn() }),
      GITHUB_FRESH,
      GITHUB_FRESH,
    ],
    [
      'ticket done, no PR, Spur and the provider, Spur polls stale',
      input({ pr: null, spurReady: false, ...waitingOn('spur') }),
      'Spur to be readable',
      'fresh polls of Spur since the last change',
    ],
    [
      'ticket done, no PR, Spur and the provider, every poll stale',
      input({
        pr: null,
        spurReady: false,
        allGithubReposReady: false,
        ...waitingOn('spur', PROVIDER),
      }),
      'Spur and session provider provider to be readable',
      'fresh polls of Spur, session provider provider and every GitHub repository since the last change',
    ],
    [
      'ticket done, no PR, Spur and the provider, both stale',
      input({ pr: null, spurReady: false, ...waitingOn('spur', PROVIDER) }),
      'Spur and session provider provider to be readable',
      'fresh polls of Spur and session provider provider since the last change',
    ],
    [
      'ticket done, no PR, Spur and the provider, only the provider stale',
      input({ pr: null, spurReady: false, ...waitingOn(PROVIDER) }),
      'session provider provider to be readable',
      PROVIDER_FRESH,
    ],
    [
      'ticket done, no PR, Spur and two providers, all blind',
      input({ pr: null, spurBlind: true, ...waitingOn('spur', PROVIDER, 'sessions:other') }),
      'Spur, session provider provider and session provider other to be readable',
      'fresh polls of Spur, session provider provider and session provider other since the last change',
    ],
    [
      'ticket done, no PR, Spur and the provider fresh, polls fresh',
      input({ pr: null, ...waitingOn() }),
      NEXT,
      NEXT,
    ],
    [
      'ticket open, no PR, Spur and the provider, Spur blind, the provider polled before the change',
      input({ pr: null, ticketDone: false, spurBlind: true, ...waitingOn('spur', PROVIDER) }),
      'Spur to be readable',
      'ticket to close, with no open PR and no live worker',
    ],
    [
      'ticket open, no PR, Spur and the provider, the provider blind, Spur polled before the change',
      input({ pr: null, ticketDone: false, spurBlind: true, ...waitingOn(PROVIDER, 'spur') }),
      'session provider provider to be readable',
      'ticket to close, with no open PR and no live worker',
    ],
  ] as const)('%s', (_name, state, lead, gate) => {
    const movesToDone = dispatch(state).moves.some((move) => move.to === 'done');
    const read = ladder(state);
    const leadText = waitsFor(read, 'UTC').text.replace(/ \(a human\)$/, '');
    const doneGate = gateWaitsFor({ column: 'done', enabled: true }, read);
    expect([leadText, doneGate]).toEqual([lead, gate]);
    // Only a pass that really moves the task to Done is promised, by the lead and the Done gate.
    expect(leadText === NEXT).toBe(movesToDone);
    expect(doneGate === NEXT).toBe(movesToDone);
  });

  it('names no provider in plain wording, in the Done gate and the To Do group gate', () => {
    const state = input({
      pr: null,
      spurReady: false,
      allGithubReposReady: false,
      ...waitingOn(PROVIDER, 'sessions:other'),
    });
    const read = ladder(state);
    const mixed = ladder(input({ pr: null, spurReady: false, ...waitingOn('spur', PROVIDER) }));
    const todo: Read = { ...read, column: 'todo', holds: [...read.holds, 'work_not_started'] };
    const plain =
      'fresh polls of a session provider and every GitHub repository since the last change';
    expect([
      gateWaitsFor({ column: 'done', enabled: true }, read, { plain: true }),
      gateWaitsFor({ column: 'todo', enabled: true }, todo, { plain: true }),
      waitsFor(read, 'UTC', { plain: true }).text,
    ]).toEqual([plain, plain, 'a session provider to be readable']);
    expect(waitsFor(mixed, 'UTC', { plain: true }).text).toBe(
      'Spur and a session provider to be readable',
    );
    expect(gateWaitsFor({ column: 'todo', enabled: true }, todo)).toBe(
      'fresh polls of session provider provider, session provider other and every GitHub repository since the last change',
    );
  });

  it('holds the task after a Review submit while the rerun CI runs: no move, no new turn', () => {
    expect(dispatch(ciRerun)).toEqual({ moves: [], turn: null });
  });
});
