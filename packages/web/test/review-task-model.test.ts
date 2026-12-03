import { describe, expect, it } from 'vitest';
import {
  actionHints,
  isYours,
  requestHeader,
  requestLink,
  reviewFacts,
  roundLines,
} from '../src/board/review-task-model.ts';
import {
  ago,
  LATE,
  NOW,
  openRound,
  own,
  parsedColumns,
  parsedRows,
  report,
  request,
  REVIEW_URL,
  round,
  shadowed,
  verdict,
  parsedRequest as get,
  requestRow as row,
  OPERATOR,
} from './reviews-fixtures.ts';

// The task view of a review request as data. `NOW` is 12:00 UTC of 2026-11-29.

const DONE_REASONS = ['merged', 'closed', 'merged_before_review', 'request_withdrawn', 'skipped'];
const facts = (value: ReturnType<typeof get>, task?: ReturnType<typeof row>) =>
  Object.fromEntries(reviewFacts(value, task, NOW).map(({ key, value: text }) => [key, text]));

describe('isYours', () => {
  it.each([
    ['a request the operator owns', 'yours', OPERATOR, true],
    ['the agent owns it', 'author', {}, false],
    ['column done without a reason', 'done', OPERATOR, false],
    ['archived', 'yours', { ...OPERATOR, membership: 'archived' }, false],
    ...DONE_REASONS.map(
      (doneReason) => [doneReason, 'done', { ...OPERATOR, doneReason }, false] as const,
    ),
  ] as [string, string, Record<string, unknown>, boolean][])('%s', (_name, column, task, yours) => {
    expect(isYours(get(column, task))).toBe(yours);
  });

  it('reads the worked column: a shadow request in Yours whose real column is Done', () => {
    const value = get('yours', { ...OPERATOR, column: 'done' });
    expect(isYours(value)).toBe(true);
    expect(facts(value)['State']).toBe('taken over: you review on GitHub');
    expect(actionHints(value, undefined)).toMatchObject({
      yours: true,
      take: ['This request is already yours.'],
    });
  });
});

describe('the header and the link', () => {
  const at = NOW;
  it('names the described column and the time in it; the id in capitals without them', () => {
    expect(requestHeader(get('agent-review'), row('agent-review'), parsedColumns(), at)).toEqual({
      column: 'REVIEW',
      time: '1h',
    });
    expect(requestHeader(get('agent-review'), undefined, undefined, at)).toEqual({
      column: 'AGENT-REVIEW',
      time: undefined,
    });
    // The two reads disagree for a moment, or the row has no `review`.
    expect(requestHeader(get('author'), row('yours'), undefined, at).time).toBeUndefined();
    expect(
      requestHeader(get('author'), row('author', { row: { review: undefined } }), undefined, at)
        .time,
    ).toBeUndefined();
  });

  it('links the pull request from its facts, else from the task link', () => {
    const link = {
      href: 'https://github.com/ex/repo/pull/12',
      label: 'Open on GitHub, ex/repo #12',
    };
    expect(requestLink(get(), row('author'))).toEqual(link);
    expect(requestLink(get(), undefined)).toEqual(link);
    expect(requestLink(get('author', {}, { links: [] }), undefined)).toBeNull();
  });
});

describe('reviewFacts', () => {
  it('lists every fact of a request that waits for its author', () => {
    const value = get('author');
    const task = row('author', {
      review: {
        round: 2,
        verdict: verdict('changes_requested', { findings: { p1: 0, p2: 1, p3: 1 } }),
      },
    });
    expect(reviewFacts(value, task, NOW)).toEqual([
      { key: 'State', value: 'changes requested: waiting for the author' },
      { key: 'Round', value: '2' },
      { key: 'Head', value: 'aaaaa12' },
      { key: 'Last verdict', value: 'changes requested · 1 P2' },
      { key: 'Ball', value: 'the author, anna' },
      { key: 'Requested', value: '10:30' },
    ]);
  });

  const RUNNING = { turn: openRound('T1') };
  const DRAFT = { pr: { draft: true } };
  it.each<[string, ReturnType<typeof get>, ReturnType<typeof row>, string, string]>([
    [
      'a running round',
      get('agent-review', {}, RUNNING),
      row('agent-review'),
      'a round is running',
      'the agent reviewer',
    ],
    [
      'a due round',
      get('agent-review'),
      row('agent-review', { review: { due: 'request' } }),
      'queued for a round',
      'the agent reviewer',
    ],
    [
      'an untaken round',
      get('agent-review', {}, { turn: openRound('T1', { taken: null }) }),
      row('agent-review'),
      'queued for a round',
      'the agent reviewer',
    ],
    [
      'nothing due',
      get('agent-review'),
      row('agent-review'),
      'in Review: no round is due',
      'nobody: no round is due',
    ],
    [
      'a draft in Review',
      get('agent-review'),
      row('agent-review', { ...DRAFT, review: { due: 'request' } }),
      'waiting for the author to mark it ready',
      'the author, anna: not ready for review',
    ],
    [
      'shadow mode',
      get('agent-review'),
      row('agent-review', { review: { due: 'request', roundRefusals: ['shadow'] } }),
      'tracked: no round in shadow mode',
      'nobody: the flow is in shadow mode',
    ],
    [
      'approved',
      get('approved'),
      row('approved', { review: { verdict: verdict('approved') } }),
      'approved: waiting for the merge',
      'the author: waiting for the merge',
    ],
    [
      'Author after a dismissed review',
      get('author'),
      row('author', { review: { verdict: verdict('dismissed') } }),
      'waiting for the author',
      'the author, anna',
    ],
    [
      'Yours',
      get('yours', OPERATOR),
      row('yours'),
      'taken over: you review on GitHub',
      'you (rev-login)',
    ],
    [
      'a round being cancelled',
      get('agent-review', { ...OPERATOR, cancelling: 'T1' }),
      row('agent-review', { review: { owner: 'operator' } }),
      'taken over: cancelling the round',
      'you (rev-login)',
    ],
    [
      'a round being cancelled on a draft',
      get('agent-review', { ...OPERATOR, cancelling: 'T1' }),
      row('agent-review', { ...DRAFT, review: { owner: 'operator' } }),
      'taken over: cancelling the round',
      'you (rev-login)',
    ],
    [
      'taken over while the source is blind',
      get('agent-review', OPERATOR),
      row('agent-review', {
        review: { owner: 'operator', roundRefusals: ['source_unreadable'] },
      }),
      'taken over: you review on GitHub',
      'you (rev-login)',
    ],
    [
      'taken over in Author with no verdict that counts, while the source is blind',
      get('author', OPERATOR),
      row('author', { review: { owner: 'operator', roundRefusals: ['source_unreadable'] } }),
      'taken over: you review on GitHub',
      'you (rev-login)',
    ],
    [
      'the operator requested changes',
      get('author', OPERATOR),
      row('author', { review: { verdict: own('changes_requested') } }),
      'you requested changes: waiting for the author',
      'the author, anna',
    ],
    [
      'the operator approved',
      get('approved', OPERATOR),
      row('approved', { review: { verdict: own('approved') } }),
      'you approved: waiting for the merge',
      'the author: waiting for the merge',
    ],
    [
      'taken over in Author',
      get('author', OPERATOR),
      row('author', { review: { verdict: verdict('changes_requested') } }),
      'changes requested: waiting for the author · taken over',
      'the author, anna',
    ],
    [
      'withdrawn',
      get('done', { doneReason: 'request_withdrawn' }),
      row('done'),
      'closed: request withdrawn',
      'nobody',
    ],
  ])('%s: who has the ball', (_name, value, task, state, ball) => {
    expect(facts(value, task)).toMatchObject({ State: state, Ball: ball });
  });

  it('tells a round nobody took and a late verdict that does not count', () => {
    const value = (entry: Record<string, unknown>, fields = {}) =>
      facts(get('yours', fields, { rounds: [round(entry)] }), row('yours'));
    expect(facts(get(), row('author'))).toMatchObject({
      Round: 'none yet',
      'Last verdict': 'none yet',
    });
    expect(value({ outcome: 'moved' })).toMatchObject({
      Round: 'none taken',
      'Last verdict': 'none yet',
    });
    const late = { outcome: 'cancelled', report: report(LATE) };
    expect(value(late, OPERATOR)['Last verdict']).toBe('none that counts: round 1 reported late');
    expect(
      value({ ...late, report: report({ ...LATE, verdict: 'skipped' }) }, OPERATOR)['Last verdict'],
    ).toBe('none yet');
  });

  it('a shadow row in Review is tracked', () => {
    const [task] = parsedRows([
      shadowed(request(12, 'agent-review', { review: { due: 'request' } })),
    ]);
    expect(facts(get('agent-review'), task)['State']).toBe('tracked: no round in shadow mode');
  });

  it('adds the draft, the moved head, whose verdict it is and the re-request', () => {
    const value = facts(
      get('author'),
      row('author', {
        ...DRAFT,
        review: {
          headMoved: true,
          due: 're_request',
          verdict: own('changes_requested'),
          requestedAt: ago(60 * 24),
        },
      }),
    );
    expect(value).toMatchObject({
      Draft: 'rounds paused',
      Head: 'aaaaa12 · moved since our review',
      'Last verdict': 'changes requested · your review',
      Requested: 'Nov 28 12:00 · re-requested since',
    });
    const approved = { headMoved: true, due: 'new_commit', verdict: verdict('approved') };
    const next = facts(get('agent-review'), row('agent-review', { review: approved }));
    expect(next['Head']).toBe('aaaaa12 · newer than our approval');
    expect(next['Requested']).toBe('10:30');
    expect(next).not.toHaveProperty('Draft');
  });

  // As the stalled-review item: every report GitHub does not show, one per review and commit.
  const later = { number: 2, turn: 'T2', startedAt: ago(60) };
  const third = { number: 3, turn: 'T3', startedAt: ago(30) };
  const gone = (id = '1', sha = 'a'.repeat(40)) => report({ boardOnly: true, reviewId: id, sha });
  it.each<[string, unknown[], string | undefined]>([
    ['none', [round({ report: report() }), round({ ...later, report: report() })], undefined],
    ['newest only', [round({ report: report() }), round({ ...later, report: gone('2') })], ' 2'],
    [
      'older only, a later round shown',
      [round({ report: gone() }), round({ ...later, report: report({ reviewId: '2' }) })],
      ' 1',
    ],
    ['older only, a later round without report', [round({ report: gone() }), round(later)], ' 1'],
    ['both', [round({ report: gone() }), round({ ...later, report: gone('2') })], 's 1 and 2'],
    [
      'three',
      [
        round({ report: gone() }),
        round({ ...later, report: gone('2') }),
        round({ ...third, report: gone('3') }),
      ],
      's 1, 2 and 3',
    ],
    [
      'one review reported twice',
      [round({ report: gone() }), round({ ...later, report: gone() })],
      ' 2',
    ],
    [
      'one review on two commits',
      [round({ report: gone() }), round({ ...later, report: gone('1', 'b'.repeat(40)) })],
      's 1 and 2',
    ],
  ])('names every round whose review GitHub does not show: %s', (_name, rounds, which) => {
    const shown = facts(get('author', {}, { rounds }), row('author'))['Review'];
    expect(shown).toBe(
      which === undefined ? undefined : `no review found on GitHub: round${which}`,
    );
    expect(reviewFacts(get('author', {}, { rounds }), undefined, NOW).at(-1)?.value).toBe(
      shown ?? 'what the task waits for',
    );
  });

  it('omits a fact an older daemon does not send', () => {
    const review = { requestedAt: undefined, reviewer: undefined, roundRefusals: undefined };
    const value = facts(get('yours', OPERATOR), row('yours', { review }));
    expect(value).not.toHaveProperty('Requested');
    expect(value['Ball']).toBe('you');
  });

  it('without a row falls back to the state and what the task waits for', () => {
    const gone = { rounds: [round({ report: report({ boardOnly: true }) })] };
    for (const task of [undefined, row('author', { row: { review: undefined } })])
      expect(reviewFacts(get('author', {}, gone), task, NOW)).toEqual([
        { key: 'State', value: 'waiting for the author' },
        { key: 'Waits for', value: 'what the task waits for', status: 'wait' },
        { key: 'Review', value: 'no review found on GitHub: round 1' },
      ]);
    expect(reviewFacts(get('yours', { membership: 'archived' }), undefined, NOW)).toEqual([
      { key: 'State', value: 'archived' },
    ]);
  });
});

describe('roundLines', () => {
  const lines = (extra: Record<string, unknown>, task: Record<string, unknown> = {}) =>
    roundLines(get('author', task, extra), NOW);
  const line = (
    entry: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    task: Record<string, unknown> = {},
  ) => {
    const [first] = lines({ rounds: [round(entry)], ...extra }, task);
    if (!first) throw new Error('no line');
    return first;
  };
  const FINDINGS = '2 blockers: 1 P1, 1 P2 · 3 P3';

  it('merges rounds and own reviews newest first, an own review with no number or counts', () => {
    const list = lines({
      rounds: [
        round({ startedAt: ago(200) }),
        round({ number: 2, turn: 'T2', startedAt: ago(100), startedBy: 'operator' }),
        round({ number: 3, turn: 'T3', startedAt: ago(100), startedBy: null }),
      ],
      ownReviews: [
        { state: 'changes_requested', head: 'b'.repeat(40), at: ago(150), url: REVIEW_URL },
        { state: 'dismissed', head: 'c'.repeat(40), at: ago(50), url: null },
      ],
    });
    expect(list.map(({ title }) => title)).toEqual([
      'Your review',
      'Round 3',
      'Round 2',
      'Your review',
      'Round 1',
    ]);
    expect(list[3]).toEqual({
      key: 'own-0',
      title: 'Your review',
      head: 'bbbbbbb',
      live: null,
      chip: { tone: 'default', text: 'changes requested' },
      words: [],
      links: [REVIEW_URL],
      missing: null,
      note: null,
      sub: '09:30 · read from GitHub',
    });
    expect(list[0]).toMatchObject({ chip: { text: 'review dismissed' }, links: [] });
    expect(list.slice(1, 3).map(({ sub }) => sub)).toEqual([
      '10:20 – 10:50',
      '10:20 – 10:50 · started by operator',
    ]);
  });

  it.each([
    [{ p1: 1, p2: 1, p3: 3 }, FINDINGS],
    [{ p1: 0, p2: 1, p3: 0 }, '1 blocker: 1 P2'],
    [{ p1: 2, p2: 0, p3: 0 }, '2 blockers: 2 P1'],
    [{ p1: 0, p2: 0, p3: 2 }, '2 P3'],
    [{ p1: 0, p2: 0, p3: 0 }, 'no findings'],
  ])('findings %j read %s', (counts, words) => {
    expect(line({ report: report(counts) }).words).toEqual([words]);
  });

  it('a submitted round shows its report, note, link, times and starter', () => {
    expect(line({ startedBy: 're_request', report: report({ note: 'One is open.' }) })).toEqual({
      key: 'T1',
      title: 'Round 1',
      head: 'aaaaaaa',
      live: null,
      chip: { tone: 'default', text: 'changes requested' },
      words: [FINDINGS],
      links: [REVIEW_URL],
      missing: null,
      note: 'One is open.',
      sub: '10:40 – 10:50 · started by re-request',
    });
  });

  const OPEN = { outcome: null, endedAt: null };
  const TAKEN = { turn: openRound('T1') };
  const AWAITED = { state: 'approved', head: 'a'.repeat(40), at: ago(3), url: REVIEW_URL };
  const CANCELLED = { outcome: 'cancelled' };
  const late = report({ late: true });
  it.each<[string, Record<string, unknown>, Record<string, unknown>, string | null, string[]]>([
    ['open, not taken', OPEN, { turn: openRound('T1', { taken: null }) }, null, ['not taken yet']],
    ['open, taken', OPEN, TAKEN, 'running', []],
    ['open, unreported', { ...OPEN, unreported: AWAITED }, TAKEN, 'not submitted to the board', []],
    ['open, late', { ...OPEN, report: late }, TAKEN, 'running', [FINDINGS, 'reported late']],
    ['cancelled, no report', CANCELLED, {}, null, ['cancelled by take-over · no verdict']],
    [
      'cancelled, report',
      { ...CANCELLED, report: report(LATE) },
      {},
      null,
      [FINDINGS, 'posted before the stop reached the reviewer'],
    ],
    ['submitted, no report', {}, {}, null, ['submitted without a report']],
    ['submitted, late report', { report: late }, {}, null, [FINDINGS, 'reported late']],
    ['moved', { outcome: 'moved' }, {}, null, ['ended without a verdict']],
    ['moved, late', { outcome: 'moved', report: late }, {}, null, [FINDINGS, 'reported late']],
    [
      'mode_changed',
      { outcome: 'mode_changed' },
      {},
      null,
      ['ended: the flow mode changed · no verdict'],
    ],
    ['archived', { outcome: 'archived' }, {}, null, ['ended: the task was archived · no verdict']],
    ['returned', { outcome: 'returned' }, {}, null, ['ended without a verdict']],
    ['corrected', { outcome: 'corrected' }, {}, null, ['ended without a verdict']],
    ['rerouted', { outcome: 'rerouted' }, {}, null, ['ended without a verdict']],
  ])('%s', (_name, entry, extra, live, words) => {
    const shown = line(entry, extra);
    expect(shown.live?.text ?? null).toBe(live);
    expect(shown.words).toEqual(words);
    if (entry['endedAt'] === null) expect(shown.sub).toBe('10:40 – … · started by request');
  });

  it('marks what runs: a working dot, a warn dot with the link, a hollow warn dot', () => {
    expect(line(OPEN, TAKEN).live).toMatchObject({ tone: 'working', hollow: false });
    const unreported = line({ ...OPEN, unreported: AWAITED }, TAKEN);
    expect(unreported.live).toMatchObject({ tone: 'warn', hollow: false });
    expect(unreported.links).toEqual([REVIEW_URL]);
    expect(line({ ...OPEN, unreported: { ...AWAITED, url: null } }, TAKEN).links).toEqual([]);
    const stopping = line(CANCELLED, {}, { cancelling: 'T1' });
    expect(stopping.live).toEqual({ tone: 'warn', hollow: true, text: 'cancelling the round…' });
    expect(stopping.words).toEqual([]);
    // A later cancellation of another turn leaves this one's outcome.
    expect(line(CANCELLED, {}, { cancelling: 'T2' }).live).toBeNull();
  });

  it('a skip has no findings and no link; a review GitHub does not show has no link', () => {
    const skipped = line({ report: report({ verdict: 'skipped', p1: 0, p2: 0, p3: 0 }) });
    expect(skipped).toMatchObject({
      chip: { text: 'skipped: trivial change' },
      words: [],
      links: [],
      missing: null,
    });
    expect(line({ report: report({ boardOnly: true }) })).toMatchObject({
      links: [],
      missing: 'no review found on GitHub',
    });
    // No poll has looked for it yet: neither posted nor missing.
    const unread = { postedAt: undefined };
    expect(line({ report: report(unread) })).toMatchObject({
      links: [],
      missing: null,
      words: [FINDINGS, 'not seen on GitHub yet'],
    });
    const stopped = { outcome: 'cancelled', report: report({ ...LATE, ...unread }) };
    expect(line(stopped).words).toEqual([FINDINGS, 'reported late', 'not seen on GitHub yet']);
    const gone = { outcome: 'cancelled', report: report({ ...LATE, boardOnly: true }) };
    expect(line(gone).words).toEqual([FINDINGS, 'reported late']);
  });

  it('never links a URL that is not http(s)', () => {
    const value = get('author', {}, { rounds: [round({ report: report() })] });
    const found = value.rounds?.[0]?.report;
    if (found) found.url = 'javascript:alert(1)';
    expect(roundLines(value, NOW)[0]?.links).toEqual([]);
  });
});
