import { describe, expect, it } from 'vitest';
import {
  actionHints,
  heldInDone,
  lateNotice,
  newRoundForm,
  reviewFacts,
  roundAnswerText,
  takeOverForm,
  requestLink,
  type TextPart,
} from '../src/board/review-task-model.ts';
import { requestPr } from '../src/board/reviews.ts';
import {
  ago,
  LATE,
  NOW,
  openRound,
  parsedRows,
  report,
  request,
  REVIEW_URL,
  round,
  verdict,
  parsedRequest as get,
  requestRow as row,
  OPERATOR,
} from './reviews-fixtures.ts';

// The two actions of a review request and the late verdict notice as data. `NOW` is 12:00 UTC.

const DONE_REASONS = ['merged', 'closed', 'merged_before_review', 'request_withdrawn', 'skipped'];
const ENDED = DONE_REASONS.slice(0, 3);
const facts = (value: ReturnType<typeof get>, task?: ReturnType<typeof row>) =>
  Object.fromEntries(reviewFacts(value, task, NOW).map(({ key, value: text }) => [key, text]));
const text = (parts: readonly TextPart[]) =>
  parts.map((part) => (typeof part === 'string' ? part : part.text)).join('');

describe('actionHints', () => {
  const closed = (reason: string) => `Closed: ${reason}. Nothing to do here.`;
  const WAIT = 'Wait until the round is cancelled.';

  it('New round repeats every reason of the daemon, in its order; Take over stays open', () => {
    const hints = (roundRefusals: string[], pr = {}) =>
      actionHints(get('agent-review'), row('agent-review', { pr, review: { roundRefusals } }));
    expect(hints([])).toEqual({ take: [], round: [], yours: false });
    const all = hints(['shadow', 'source_unreadable', 'draft', 'no_orchestrator', 'dev_task']);
    expect(all.take).toEqual([]);
    expect(all.round).toEqual([
      'Shadow mode: the agent does not review, so no round starts.',
      'The request source is unreadable: rounds are paused.',
      'Draft: rounds paused. New round opens when the pull request is ready for review.',
      'No orchestrator is bound to Review, so no session takes a round.',
      'A dev task holds this pull request. Unlink it there first.',
    ]);
    expect(hints(['cancelling', 'facts_unread']).round).toEqual([
      WAIT,
      'The board has not read the pull request yet. Try again after its next poll.',
    ]);
    expect(hints(['pr_ended'], { state: 'merged' })).toEqual({
      take: [closed('merged')],
      round: [closed('merged')],
      yours: false,
    });
    // A running round is no reason.
    const running = get('agent-review', {}, { turn: openRound('T1') });
    expect(actionHints(running, row('agent-review'))).toMatchObject({ take: [], round: [] });
  });

  // Without the row nothing tells a draft, a blind source or a missing orchestrator.
  const UNKNOWN =
    "The board has not read whether a round can start. Open the request from its project's board.";
  it.each([
    ['no row', undefined, [UNKNOWN]],
    ['an older row', row('author', { review: { roundRefusals: undefined } }), []],
  ])('%s: only the reasons of task.get', (_name, task, unknown) => {
    const hints = (column: string, fields = {}, extra = {}) =>
      actionHints(get(column, fields, extra), task);
    expect(hints('author')).toEqual({ take: [], round: unknown, yours: false });
    expect(hints('agent-review', {}, { turn: openRound('T1') }).round).toEqual(unknown);
    const archived = hints('author', { membership: 'archived' });
    expect(archived.take).toEqual(['This task is archived.']);
    expect(archived.round).toEqual(archived.take);
    expect(hints('yours', { ...OPERATOR, cancelling: 'T1' })).toEqual({
      take: [WAIT, 'This request is already yours.'],
      round: [WAIT],
      yours: true,
    });
    expect(hints('yours', OPERATOR)).toEqual({
      take: ['This request is already yours.'],
      round: unknown,
      yours: true,
    });
  });

  it.each(
    DONE_REASONS.flatMap((reason) => [{}, OPERATOR].map((owner) => [reason, owner] as const)),
  )('in Done (%s, %j) only an ended pull request closes both actions', (doneReason, owner) => {
    const {
      take,
      round: next,
      yours,
    } = actionHints(get('done', { ...owner, doneReason }), undefined);
    expect(yours).toBe(false);
    expect(take).toEqual(
      ENDED.includes(doneReason) ? [closed(doneReason.replaceAll('_', ' '))] : [],
    );
    expect(next).toEqual(take.length > 0 ? take : [UNKNOWN]);
  });

  // Take over follows the pull request's current state, as `review.take` takes a Done request; New
  // round repeats the daemon's refusals. `doneReason` can be older than a reopen.
  const DEV = 'A dev task holds this pull request. Unlink it there first.';
  const BLIND = 'The request source is unreadable: rounds are paused.';
  const links = (state?: string) => ({
    links: [
      { kind: 'pr', ref: 'ex/repo#12', role: null, ...(state === undefined ? {} : { state }) },
    ],
  });
  const done = (state: string, roundRefusals?: string[]) =>
    row('done', { pr: { state }, review: { roundRefusals } });
  it.each<
    [
      string,
      string,
      ReturnType<typeof links>,
      ReturnType<typeof row> | undefined,
      string[],
      string[],
    ]
  >([
    ['reopened, held', 'closed', links('open'), done('open', ['dev_task']), [], [DEV]],
    ['reopened, no row', 'closed', links('open'), undefined, [], [UNKNOWN]],
    ['reopened, older row', 'closed', links('open'), done('open'), [], []],
    [
      'reopened, unreadable',
      'closed',
      links('open'),
      done('open', ['source_unreadable']),
      [],
      [BLIND],
    ],
    ['merged, follow-up open', 'merged', links('open'), done('open', []), [], []],
    [
      'closed, unreadable',
      'closed',
      links('closed'),
      done('closed', ['source_unreadable', 'pr_ended']),
      [closed('closed')],
      [BLIND, closed('closed')],
    ],
    [
      'merged before review',
      'merged_before_review',
      links('merged'),
      done('merged', ['pr_ended']),
      [closed('merged before review')],
      [closed('merged before review')],
    ],
    [
      'withdrawn, then closed',
      'request_withdrawn',
      links('closed'),
      undefined,
      [closed('closed')],
      [closed('closed')],
    ],
    [
      'withdrawn, older row closed',
      'request_withdrawn',
      links('closed'),
      done('closed'),
      [closed('closed')],
      [closed('closed')],
    ],
    ['state not read', 'closed', links(), undefined, [closed('closed')], [closed('closed')]],
  ])('in Done: %s', (_name, doneReason, extra, task, take, next) => {
    const value = get('done', { doneReason }, extra);
    expect(actionHints(value, task)).toEqual({ take, round: next, yours: false });
  });

  it('a closed pull request that is open again is not called closed', () => {
    const value = get('done', { doneReason: 'closed' }, links('open'));
    expect(facts(value, done('open', ['dev_task']))).toMatchObject({
      State: 'in Done: the pull request is open',
      Ball: 'nobody',
    });
    expect(facts(value)['State']).toBe('in Done: the pull request is open');
    expect(facts(get('done', { doneReason: 'closed' }))['State']).toBe('closed: closed');
    const archived = { doneReason: 'closed', membership: 'archived' };
    expect(facts(get('done', archived, links('open')))['State']).toBe('closed: closed');
  });

  it.each([...DONE_REASONS.map((doneReason) => ({ doneReason })), { membership: 'archived' }])(
    'a request that ended as %j is never called yours',
    (ended) => {
      const value = get(
        'done',
        { ...OPERATOR, ...ended },
        { rounds: [round({ outcome: 'cancelled', report: report(LATE) })] },
      );
      const task = row('done', {
        review: { owner: 'operator', verdict: verdict('changes_requested') },
      });
      const hints = actionHints(value, task);
      expect(hints.yours).toBe(false);
      expect(lateNotice(value, task, NOW)).toBeNull();
      expect(facts(value, task)['Ball']).toBe('nobody');
      const said = JSON.stringify([facts(value, task), facts(value), hints.take, hints.round]);
      expect(said).not.toMatch(/\byours?\b|\byou\b/i);
    },
  );
});

const note = (value: ReturnType<typeof get>, task?: ReturnType<typeof row>) => {
  const form = newRoundForm(value, task);
  return { go: form.go, note: text(form.note) };
};

describe('the forms', () => {
  const POSTS = 'The reviewer posts its verdict to GitHub as rev-login.';

  it('New round starts the next round on the head', () => {
    expect(note(get('author', {}, { rounds: [round()] }), row('author'))).toEqual({
      go: 'Start round 2',
      note: `Starts round 2 on head aaaaa12 now, without a re-request. ${POSTS}`,
    });
    expect(note(get()).note).toBe(
      'Starts round 1 on the current head now, without a re-request. The reviewer posts its verdict to GitHub.',
    );
  });

  it('queues behind a running round, and changes nothing while one waits', () => {
    const open = round({ outcome: null, endedAt: null });
    const value = (taken?: null) =>
      get(
        'agent-review',
        {},
        { rounds: [open], turn: openRound('T1', taken === null ? { taken } : {}) },
      );
    expect(note(value(), row('agent-review'))).toEqual({
      go: 'Queue round 2',
      note: `Queues round 2 behind the running one. ${POSTS}`,
    });
    expect(note(value(null), row('agent-review'))).toEqual({
      go: 'Round 1 already waits',
      note: 'Round 1 already waits for the reviewer; asking again changes nothing.',
    });
  });

  it.each(['yours', 'done'])('hands back a request the operator owns in %s', (column) => {
    const value = get(column, OPERATOR, { rounds: [round()] });
    expect(note(value, row(column))).toEqual({
      go: 'Hand back and start round 2',
      note: `Hands this pull request back to the agent and starts a round on aaaaa12. ${POSTS}`,
    });
    expect(note(value).note).toContain('starts a round on the current head.');
  });

  it('Take over names the running round it cancels', () => {
    const { label, note: plain } = takeOverForm(get(), undefined);
    expect(label).toBe('Take over #12: reason');
    expect(plain).not.toContain('cancelled');
    expect(takeOverForm(get('agent-review', {}, { turn: openRound('T1') }), undefined).note).toBe(
      `The running round is cancelled. ${plain}`,
    );
  });
});

describe('the pull request a round runs on', () => {
  // The request was linked to a follow-up: #12 is closed, and the daemon works #13.
  const linked = (reviewPr?: string) => {
    const [first] = parsedRows([request(12, 'author')]);
    const [second] = parsedRows([request(13, 'author')]);
    if (!first?.prs || !second?.prs) throw new Error('no facts');
    const [old] = first.prs;
    if (!old) throw new Error('no facts');
    return {
      ...first,
      ...(reviewPr === undefined ? {} : { reviewPr }),
      prs: [{ ...old, state: 'closed' as const }, ...second.prs],
    };
  };
  const links = [
    { kind: 'pr', ref: 'ex/repo#12', role: null, state: 'closed' },
    { kind: 'pr', ref: 'ex/repo#13', role: null, state: 'open' },
  ];
  const fields = { reviewPr: 'ex/repo#13' };

  it('gives the confirmation, the facts, the link and the hints', () => {
    const value = get('author', fields, { links });
    const task = linked('EX/repo#13');
    expect(note(value, task).note).toContain('on head aaaaa13 of EX/repo#13 now');
    expect(note(value).note).toContain('on the current head of ex/repo#13 now');
    expect(facts(value, task)['Head']).toBe('aaaaa13');
    expect(requestPr(task)?.title).toBe('Request 13');
    expect(requestLink(value, task)?.href).toBe('https://github.com/ex/repo/pull/13');
    expect(requestLink(value, undefined)?.href).toBe('https://github.com/ex/repo/pull/13');
    expect(actionHints(value, task).take).toEqual([]);
  });

  it('is the one of the key without reviewPr, and none while its facts are not read', () => {
    expect(requestPr(linked())?.number).toBe(12);
    expect(requestPr(linked('ex/repo#14'))).toBeUndefined();
  });
});

describe('what a confirmed New round says', () => {
  const at = { startedAt: ago(5) };
  it.each([
    ['not read yet', [], false, 'The round was requested.'],
    ['still waiting', [{ outcome: null, endedAt: null }], false, 'Round 1 was requested.'],
    ['finished', [{}], false, 'Round 1 was requested.'],
    [
      'finished, a later one open',
      [{}, { number: 2, turn: 'T2' }],
      false,
      'Round 1 was requested.',
    ],
    ['behind a round not read yet', [], true, 'The round was queued.'],
    ['behind the running one', [{ outcome: null, endedAt: null }], true, 'Round 2 was queued.'],
    ['started since', [{}, { number: 2, turn: 'T2' }], true, 'Round 2 was queued.'],
  ] as [string, Record<string, unknown>[], boolean, string][])(
    'the round of the answer is %s (%j, queued %s)',
    (_name, entries, queued, said) => {
      const value = get(
        'author',
        {},
        { rounds: entries.map((entry) => round({ ...at, ...entry })) },
      );
      expect(roundAnswerText(value, { turn: 'T1', queued, already: false })).toBe(said);
    },
  );
});

describe('a Done request whose pull request a dev task holds', () => {
  const HELD =
    'A dev task holds this pull request, so the request stays in Done until it is unlinked there.';
  it('Take over says the request stays in Done, and stays open', () => {
    const value = get('done', { doneReason: 'request_withdrawn' });
    const task = row('done', { review: { roundRefusals: ['dev_task'] } });
    expect(takeOverForm(value, task).note).toBe(`${takeOverForm(value, row('done')).note} ${HELD}`);
    expect(takeOverForm(value, undefined).note).not.toContain('dev task');
    // Unlinking brings no merged or closed request back.
    expect(
      heldInDone(row('done', { review: { roundRefusals: ['pr_ended', 'dev_task'] } })),
    ).toBeNull();
    expect(actionHints(value, task).take).toEqual([]);
  });
});

describe('the late verdict notice', () => {
  const LAST = { outcome: 'cancelled', report: report(LATE) };
  const notice = (
    entry: Record<string, unknown> = {},
    task: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) =>
    lateNotice(
      get('yours', { ...OPERATOR, ...task }, { rounds: [round({ ...LAST, ...entry })], ...extra }),
      row('yours'),
      NOW,
    );
  const ownAt = (minutes: number) => ({
    ownReviews: [{ state: 'approved', head: 'a'.repeat(40), at: ago(minutes), url: null }],
  });

  it('says the verdict was posted and the request is still yours', () => {
    expect(notice()).toEqual({
      text: 'Round 1 posted "changes requested" to GitHub as rev-login at 10:48, before the stop reached the reviewer. The pull request is still yours.',
      href: REVIEW_URL,
    });
    expect(notice({}, {}, ownAt(75))).not.toBeNull();
  });

  it.each<[string, ReturnType<typeof notice>]>([
    ['the stop is not confirmed', notice({}, { cancelling: 'T1' })],
    ['handed back', notice({}, { reviewOwner: undefined })],
    ['merged', notice({}, { doneReason: 'merged' })],
    ['archived', notice({}, { membership: 'archived' })],
    ['the newest round was not cancelled', notice({ outcome: 'moved' })],
    ['no report', notice({ report: null })],
    ['a report with no late text', notice({ report: report() })],
    ['a skip', notice({ report: report({ ...LATE, verdict: 'skipped' }) })],
    ['a review GitHub does not show', notice({ report: report({ ...LATE, boardOnly: true }) })],
    [
      'a review no poll has looked for yet',
      notice({ report: report({ ...LATE, postedAt: undefined }) }),
    ],
    ['a later own review', notice({}, {}, ownAt(60))],
    ['an own review between the posting and its report', notice({}, {}, ownAt(71))],
  ])('is gone with: %s', (_name, shown) => {
    expect(shown).toBeNull();
  });
});
