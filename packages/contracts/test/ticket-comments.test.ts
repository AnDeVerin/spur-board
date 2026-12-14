import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Adapter,
  COMMENT_EXCERPT_MAX,
  type CommentGate,
  type CommentWatch,
  type EntityStatus,
  type PollContext,
  type TicketCommentReader,
  type TicketCommentResult,
  type TicketCommentValue,
  type TicketEntityRef,
  batchSchema,
  commentGateSchema,
  ticketCommentValueSchema,
} from '../src/index.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));

const ticketFacts = {
  trackerId: 'web',
  id: '10042',
  key: 'PROJ-123',
  title: 'Add the login page',
  status: 'To Do',
  assignee: null,
  sprint: null,
  labels: [],
  inFilter: true,
  url: 'https://example.atlassian.net/browse/PROJ-123',
  updatedAt: '2026-11-01T09:00:00Z',
};

const newest = {
  id: '20001',
  author: 'reporter',
  at: '2026-11-01T10:00:00Z',
  url: 'https://example.atlassian.net/browse/PROJ-123?focusedCommentId=20001',
  excerpt: 'Target the v2 API.',
};

function withComments(comments: unknown): Record<string, unknown> {
  return {
    source: 'jira:web',
    observedAt: '2026-11-01T12:00:00Z',
    complete: true,
    items: [{ kind: 'ticket', facts: ticketFacts, comments }],
    entities: [],
  };
}

describe('ticket item comments', () => {
  it('accepts a ticket item with comments, a null newest, and none', () => {
    const gate = '2026-11-01T09:00:00Z|3';
    const parsed = batchSchema.parse(withComments({ gate, newest }));
    expect(parsed.items[0]).toMatchObject({ comments: { gate, newest } });
    expect(batchSchema.safeParse(withComments({ gate, newest: null })).success).toBe(true);
    const plain = batchSchema.parse({ ...withComments(undefined), items: [] });
    expect(plain.items).toEqual([]);
  });

  it.each([
    [
      'an excerpt over the cap',
      { newest: { ...newest, excerpt: 'x'.repeat(COMMENT_EXCERPT_MAX + 1) } },
    ],
    ['an unknown comments key', { newest, extra: true }],
    ['an unknown comment key', { newest: { ...newest, body: 'full text' } }],
    ['an empty gate', { gate: '', newest }],
    ['a non-web comment url', { newest: { ...newest, url: 'ftp://example.com/c/1' } }],
    ['an author over 256 chars', { newest: { ...newest, author: 'a'.repeat(257) } }],
  ])('rejects %s', (_, override) => {
    const comments = { gate: 'g1', ...override };
    expect(batchSchema.safeParse(withComments(comments)).success).toBe(false);
  });

  it('keeps an excerpt at the cap', () => {
    const excerpt = 'x'.repeat(COMMENT_EXCERPT_MAX);
    const comments = { gate: 'g1', newest: { ...newest, excerpt } };
    expect(batchSchema.safeParse(withComments(comments)).success).toBe(true);
  });
});

describe('newest-comment value', () => {
  const values: Record<EntityStatus, { valid: unknown; invalid: unknown }> = {
    ok: {
      valid: { status: 'ok', ticketStatus: 'open', gate: 'g1', newest },
      invalid: { status: 'ok', gate: 'g1', newest },
    },
    not_found: { valid: { status: 'not_found' }, invalid: { status: 'not_found', gate: 'g1' } },
    no_access: { valid: { status: 'no_access' }, invalid: { status: 'no_access', newest: null } },
  };

  it.each(Object.entries(values))('parses a valid %s value and rejects an invalid one', (_, c) => {
    expect(ticketCommentValueSchema.safeParse(c.valid).success).toBe(true);
    expect(ticketCommentValueSchema.safeParse(c.invalid).success).toBe(false);
  });

  it('accepts an ok value with no comment and rejects an empty ticket status', () => {
    const value = { status: 'ok', ticketStatus: 'closed', gate: 'g1', newest: null };
    expect(ticketCommentValueSchema.safeParse(value).success).toBe(true);
    expect(ticketCommentValueSchema.safeParse({ ...value, ticketStatus: '' }).success).toBe(false);
  });
});

describe('A11 text', () => {
  const source = readFileSync(join(root, 'packages/contracts/src/adapters.ts'), 'utf8');

  it('states the comment watch rules in A11', () => {
    const start = source.indexOf('- A11:');
    const a11 = source.slice(start, source.indexOf('*/', start));
    expect(start).toBeGreaterThan(0);
    expect(a11).toContain('commentWatches');
    expect(a11).toContain('no comment request');
    expect(a11).toContain('never parses');
    expect(a11).toContain('throttled');
  });

  it('names the A11 exception in A3 and A1', () => {
    const a3 = source.slice(source.indexOf('- A3:'), source.indexOf('- A4:'));
    const a1 = source.slice(source.indexOf('- A1:'), source.indexOf('- A2:'));
    expect(a3).toContain('A11');
    expect(a1).toContain('A11');
  });
});

describe('ticket comment types', () => {
  const ref: TicketEntityRef = { kind: 'ticket', trackerId: 'web', id: '10042', key: 'PROJ-123' };

  it('lets an adapter read the newest comment', () => {
    const value: TicketCommentValue = { status: 'not_found' };
    const adapter = {
      id: 'jira:web',
      intervalMs: 60_000,
      poll: () => Promise.reject(new Error('unused')),
      newestComment: () => Promise.resolve(value),
    };
    expectTypeOf(adapter).toExtend<Adapter>();
    expectTypeOf<Parameters<NonNullable<Adapter['newestComment']>>>().toEqualTypeOf<
      [TicketEntityRef, Pick<PollContext, 'signal'>]
    >();
    expectTypeOf({ ...adapter, newestComment: () => Promise.resolve(1) }).not.toExtend<Adapter>();
  });

  it('lets a reader answer a result and core pass watches by stable id', () => {
    const result: TicketCommentResult = { ok: false, error: { kind: 'stopped', message: 'off' } };
    const reader = { newestComment: () => Promise.resolve(result) };
    expectTypeOf(reader).toExtend<TicketCommentReader>();
    expectTypeOf<Parameters<TicketCommentReader['newestComment']>>().toEqualTypeOf<
      [string, TicketEntityRef, { timeoutMs: number }]
    >();
    expectTypeOf({ newestComment: () => Promise.resolve(1) }).not.toExtend<TicketCommentReader>();
    const gate: CommentGate = commentGateSchema.parse('g1');
    const watch: CommentWatch = { ref: { ...ref, id: '10042' }, gate };
    expectTypeOf(watch).toExtend<NonNullable<PollContext['commentWatches']>[number]>();
    expectTypeOf({
      ref: { kind: 'ticket', trackerId: 'web', key: 'PROJ-123' },
      gate,
    }).not.toExtend<CommentWatch>();
    expectTypeOf({ ref: watch.ref, gate: 'g1' }).not.toExtend<CommentWatch>();
  });
});
