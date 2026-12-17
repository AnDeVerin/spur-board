import type { PrFeedback } from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AT,
  closeStores,
  EARLIER,
  entry,
  FEEDBACK,
  KEY,
  LATER,
  lastBlock,
  PR_URL,
  PRS,
  prFact,
  QUESTION,
  read,
  setup,
} from '../support/hold-pr.ts';

afterEach(closeStores);

describe('block.hold --watch pr-comment', () => {
  it('stores the watch with the newest entry of any author as baseline, draft included', async () => {
    const b = await setup();
    const result = await b.hold();
    expect(b.calls).toEqual([
      [PRS, { kind: 'pr', repo: 'Org/Repo', number: 5 }, { timeoutMs: 10_000 }],
    ]);
    expect(result.watch).toEqual({
      kind: 'pr-comment',
      pr: 'Org/Repo#5',
      newest: { author: 'operator', at: AT, url: QUESTION.url },
    });
    expect(await b.watches()).toEqual([
      {
        block_id: Number(result.block.id.slice(1)),
        repo: 'Org/Repo',
        number: 5,
        baseline_key: 'comment:100',
        baseline_at: AT,
        end_key: null,
        end_kind: null,
        end_state: null,
        end_author: null,
        end_at: null,
        end_url: null,
        end_pr_state: null,
        created_at: AT,
      },
    ]);
    expect(await b.store.db.selectFrom('block_watch').selectAll().execute()).toEqual([]);
  });

  it('answers the pull request URL as newest.url when the entry has none', async () => {
    const b = await setup({
      answer: read(prFact({ feedback: [{ ...QUESTION, kind: 'review', url: undefined }] })),
    });
    expect((await b.hold()).watch).toMatchObject({ newest: { url: PR_URL } });
    expect(await b.watches()).toEqual([expect.objectContaining({ baseline_key: 'review:100' })]);
  });

  it('answers a null newest for a pull request with no comment or review', async () => {
    const b = await setup({ answer: read(prFact({ feedback: [] })) });
    expect((await b.hold()).watch).toEqual({ kind: 'pr-comment', pr: 'Org/Repo#5', newest: null });
    expect(await b.watches()).toEqual([
      expect.objectContaining({ baseline_key: null, baseline_at: null }),
    ]);
  });

  it('a hold without a watch polls nothing', async () => {
    const b = await setup();
    const result = await b.hold(KEY, true);
    expect(result).not.toHaveProperty('watch');
    expect(b.calls).toEqual([]);
    expect(await b.watches()).toEqual([]);
  });

  // The demand read's classification is in hold-pr-watch-read.test.ts.
  it.each([
    { name: 'no linked pull request', hint: 'no active', linked: false },
    { name: 'only a conflict-state link', hint: 'no active', edit: 'c' },
  ])('refuses with pr_not_watchable before any read: $name', async ({ hint, linked, edit }) => {
    const b = await setup(linked === undefined ? {} : { linked });
    if (edit !== undefined)
      await b.store.db
        .updateTable('link')
        .set({ pr_state: 'conflict' })
        .where('entity', '=', 'pr')
        .execute();
    const before = await b.store.db.selectFrom('event').select('id').execute();
    const refused = b.hold();
    await expect(refused).rejects.toMatchObject({ code: 'pr_not_watchable' });
    const error = (await refused.catch((caught: unknown) => caught)) as { hint: string };
    expect(error.hint).toContain(hint);
    expect(b.calls).toEqual([]);
    expect(await b.watches()).toEqual([]);
    expect((await b.blocks()).filter((row) => row.type === 'hold')).toEqual([]);
    expect(await b.store.db.selectFrom('event').select('id').execute()).toEqual(before);
    const commands = await b.store.db.selectFrom('command').selectAll().execute();
    expect(commands.filter((row) => row.operation === 'block.hold')).toEqual([]);
  });

  it('holds on a link stored closed when the read shows it open, and commits the reopen', async () => {
    const b = await setup();
    await b.store.db.updateTable('link').set({ pr_open: 0 }).where('entity', '=', 'pr').execute();
    // The runner commits the demand read's observation before it answers.
    b.during(() => b.poll());
    const result = await b.hold();
    expect(result.watch).toMatchObject({ kind: 'pr-comment', pr: 'Org/Repo#5' });
    expect(await b.watches()).toEqual([expect.objectContaining({ repo: 'Org/Repo', number: 5 })]);
    const links = await b.store.db
      .selectFrom('link')
      .select('pr_open')
      .where('entity', '=', 'pr')
      .execute();
    expect(links).toEqual([{ pr_open: 1 }]);
  });

  it('refuses with pr_unavailable when the link changed during the read', async () => {
    const b = await setup();
    b.during(async () => {
      await b.store.db.updateTable('link').set({ number: 6 }).where('entity', '=', 'pr').execute();
    });
    await expect(b.hold()).rejects.toMatchObject({ code: 'pr_unavailable' });
    expect(await b.watches()).toEqual([]);
    expect(await b.blocks()).toEqual([]);
  });
});

describe('the poll of a watched pull request', () => {
  const review = (state?: PrFeedback['state']) =>
    entry('201', LATER, { kind: 'review', ...(state === undefined ? {} : { state }) });
  it.each([
    { name: 'a comment', reply: entry('201', LATER), kind: 'comment', state: null },
    { name: 'an approval', reply: review('approved'), kind: 'review', state: 'approved' },
    {
      name: 'a change request',
      reply: review('changes_requested'),
      kind: 'review',
      state: 'changes_requested',
    },
    { name: 'a commented review', reply: review('commented'), kind: 'review', state: 'commented' },
    { name: 'a dismissed review', reply: review('dismissed'), kind: 'review', state: 'dismissed' },
    { name: 'a review with no state', reply: review(), kind: 'review', state: null },
    {
      name: 'a thread reply',
      reply: {
        ...review('commented'),
        comments: [{ id: 'rc-1', threadId: 't-1', url: `${PR_URL}#discussion_r1` }],
      },
      kind: 'review',
      state: 'commented',
    },
    { name: 'a deleted account', reply: entry('201', LATER, { login: null }), kind: 'comment' },
  ])('ends the hold on $name', async ({ reply, kind, state }) => {
    const b = await setup();
    const { block } = await b.hold();
    await b.poll({ feedback: [...FEEDBACK, reply] });
    expect(await lastBlock(b)).toMatchObject({
      id: Number(block.id.slice(1)),
      state: 'unblocked',
      outcome: 'reason',
      outcome_reason: 'new reply in the pull request',
      unblocked_by: 'system',
      unblocked_at: LATER,
    });
    expect(await b.watches()).toEqual([
      expect.objectContaining({
        end_key: `${kind}:201`,
        end_kind: kind,
        end_state: state ?? null,
        end_author: reply.author?.login ?? null,
        end_at: LATER,
        end_url: reply.url,
        end_pr_state: 'open',
      }),
    ]);
    const events = await b.store.db.selectFrom('event').selectAll().execute();
    expect(events.filter((event) => event.kind === 'block_unblocked')).toHaveLength(1);
  });

  it('a reply at the baseline instant with another id ends it', async () => {
    const b = await setup();
    await b.hold();
    await b.poll({ feedback: [...FEEDBACK, entry('101', AT)] });
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: 'comment:101' })]);
  });

  it('closes on the oldest of several matches', async () => {
    const b = await setup();
    await b.hold();
    const late = entry('300', '2026-12-01T10:07:00.000Z');
    const early = entry('250', '2026-12-01T10:06:00.000Z', { kind: 'review', state: 'approved' });
    await b.poll({ feedback: [...FEEDBACK, late, early] });
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: 'review:250' })]);
  });

  it.each([
    {
      name: 'the agent login in upper case',
      over: { feedback: [...FEEDBACK, entry('201', LATER, { login: 'OPERATOR' })] },
    },
    { name: 'a bot', over: { feedback: [...FEEDBACK, entry('201', LATER, { bot: true })] } },
    {
      name: 'a reviewer-service status comment',
      over: {
        feedback: [...FEEDBACK, entry('201', LATER, { login: 'owner', statusComment: true })],
      },
    },
    { name: 'the baseline entry again', over: { feedback: FEEDBACK } },
    {
      name: 'an entry posted before the baseline',
      over: { feedback: [entry('80', EARLIER), ...FEEDBACK] },
    },
    {
      name: 'an edit of an older entry',
      over: { feedback: [{ ...entry('90', EARLIER), editedAt: LATER }, QUESTION] },
    },
    { name: 'a push', over: { headSha: 'b'.repeat(40) } },
    {
      name: 'a checks change',
      over: {
        checks: [{ name: 'ci', state: 'success' as const, completedAt: LATER }],
      },
    },
    { name: 'a draft toggle', over: { draft: false } },
  ])('keeps the hold on $name', async ({ over }) => {
    const b = await setup();
    await b.hold();
    await b.poll(over);
    expect((await lastBlock(b))?.state).toBe('open');
    expect(await b.watches()).toEqual([expect.objectContaining({ end_key: null })]);
  });

  it('evaluates on a read with unchanged facts', async () => {
    // The scheduled poll stored the reply before the hold; the demand read the hold took did not
    // carry it yet. The next read of the same facts still ends the hold.
    const b = await setup();
    const replied = { feedback: [...FEEDBACK, entry('201', LATER)] };
    await b.poll(replied);
    await b.hold();
    await b.poll(replied);
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it('a ticket comment read leaves a pull request watch alone', async () => {
    const b = await setup();
    await b.hold();
    await b.pollTicket();
    expect((await lastBlock(b))?.state).toBe('open');
  });

  it('keeps watching the original pull request after a re-link', async () => {
    const b = await setup();
    await b.hold();
    await b.store.db.updateTable('link').set({ banned: 1 }).where('entity', '=', 'pr').execute();
    const reply = { feedback: [...FEEDBACK, entry('201', LATER)] };
    await b.poll({ number: 6, url: 'https://github.com/Org/Repo/pull/6', ...reply });
    expect((await lastBlock(b))?.state).toBe('open');
    await b.poll(reply);
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it('matches the repo in any letter case', async () => {
    const b = await setup();
    await b.hold();
    await b.poll({ repo: 'org/REPO', feedback: [...FEEDBACK, entry('201', LATER)] });
    expect((await lastBlock(b))?.state).toBe('unblocked');
  });

  it.each(['closed', 'merged'] as const)(
    'ends the hold when the pull request is %s',
    async (state) => {
      const b = await setup();
      await b.hold();
      await b.poll({ state });
      expect(await lastBlock(b)).toMatchObject({
        state: 'unblocked',
        outcome_reason: `pull request ${state}`,
      });
      expect(await b.watches()).toEqual([
        expect.objectContaining({ end_key: null, end_url: PR_URL, end_pr_state: state }),
      ]);
    },
  );
});
