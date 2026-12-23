import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  ADAPTER_ERROR_KINDS,
  type Adapter,
  AdapterError,
  type Batch,
  ENTITY_STATUSES,
  type EntityStatus,
  type FactKind,
  MIRROR_FAILURE_CODES,
  MIRROR_FAILURES,
  POLL_PR_ERROR_KINDS,
  type PollPrError,
  type PollPrErrorKind,
  type PollContext,
  type PollPrResult,
  type PrEntityRef,
  type PrPoller,
  batchSchema,
  isSessionSource,
  sessionSource,
  sessionSources,
} from '../src/index.ts';
import { walk } from './json-schema-walk.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const ownFile = fileURLToPath(import.meta.url);
const sha = 'b'.repeat(40);

function batch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: 'github',
    observedAt: '2026-11-01T12:00:00Z',
    complete: true,
    items: [],
    entities: [],
    ...overrides,
  };
}

const prFacts = {
  repo: 'acme/web',
  number: 42,
  url: 'https://github.com/acme/web/pull/42',
  title: 'PROJ-123 Add the login page',
  author: 'octocat',
  headSha: sha,
  headBranch: 'PROJ-123-login-page',
  state: 'open',
  draft: false,
  mergeable: 'unknown',
  mergeState: 'unknown',
  requiredChecks: [],
  checks: [],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [],
  ticketKeys: ['PROJ-123'],
  updatedAt: '2026-11-01T11:00:00Z',
};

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

const sessionFacts = {
  id: 'demo-worker-1',
  spurProject: 'demo',
  branch: null,
  pr: null,
  links: {},
  lifecycle: 'running',
  health: 'waiting',
  healthSince: '2026-11-01T11:50:00Z',
  lastActivityAt: null,
  endedAt: null,
  endReason: null,
};

const items: Record<FactKind, { valid: unknown; invalid: unknown }> = {
  pr: { valid: { kind: 'pr', facts: prFacts }, invalid: { kind: 'pr', facts: ticketFacts } },
  ticket: {
    valid: { kind: 'ticket', facts: ticketFacts },
    invalid: { kind: 'ticket', facts: { ...ticketFacts, inFilter: 'yes' } },
  },
  session: {
    valid: { kind: 'session', facts: sessionFacts },
    invalid: { kind: 'session', facts: { ...sessionFacts, endReason: 'complete' } },
  },
};

const prRef = { kind: 'pr', repo: 'acme/web', number: 42 };
const ticketRef = { kind: 'ticket', trackerId: 'web', id: '10042', key: 'PROJ-123' };
const sessionRef = { kind: 'session', id: 'demo-worker-1' };

const entities: Record<EntityStatus, { entity: unknown; items: unknown[] }> = {
  ok: { entity: { ref: prRef, status: 'ok' }, items: [items.pr.valid] },
  not_found: { entity: { ref: sessionRef, status: 'not_found' }, items: [] },
  no_access: { entity: { ref: ticketRef, status: 'no_access' }, items: [] },
};

describe('batch', () => {
  it.each(Object.entries(items))('parses a valid %s item and rejects an invalid one', (_k, i) => {
    expect(batchSchema.safeParse(batch({ items: [i.valid] })).success).toBe(true);
    expect(batchSchema.safeParse(batch({ items: [i.invalid] })).success).toBe(false);
  });

  it('has an entity fixture for every status', () => {
    expect(Object.keys(entities)).toEqual([...ENTITY_STATUSES]);
  });

  it.each(Object.entries(entities))('parses a %s entity', (_status, e) => {
    expect(batchSchema.safeParse(batch({ entities: [e.entity], items: e.items })).success).toBe(
      true,
    );
  });

  it('rejects an unknown entity status', () => {
    const entity = { ref: { kind: 'session', id: 'demo-worker-1' }, status: 'gone' };
    expect(batchSchema.safeParse(batch({ entities: [entity] })).success).toBe(false);
  });

  it('parses a complete batch with a session that answered 404 and no item', () => {
    const input = batch({
      source: 'spur',
      complete: true,
      entities: [{ ref: { kind: 'session', id: 'demo-worker-1' }, status: 'not_found' }],
      items: [],
    });
    expect(batchSchema.parse(input)).toEqual(input);
  });

  it.each<[string, unknown, unknown[], string]>([
    [
      'an ok entity without its item',
      { ref: prRef, status: 'ok' },
      [],
      'An ok entity needs its item',
    ],
    [
      'a no_access entity with an item',
      { ref: ticketRef, status: 'no_access' },
      [items.ticket.valid],
      'A no_access entity has no item',
    ],
    [
      'a not_found entity with an item',
      { ref: sessionRef, status: 'not_found' },
      [items.session.valid],
      'A not_found entity has no item',
    ],
  ])('rejects %s', (_name, entity, batchItems, message) => {
    const result = batchSchema.safeParse(batch({ entities: [entity], items: batchItems }));
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['entities', 0, 'status'], message }),
    ]);
  });

  it('rejects a requested entity listed twice', () => {
    const entity = { ref: sessionRef, status: 'not_found' };
    const result = batchSchema.safeParse(batch({ entities: [entity, entity] }));
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ['entities', 1, 'ref'],
        message: 'List each requested entity once',
      }),
    ]);
  });

  it('rejects one entity reported in two items', () => {
    const result = batchSchema.safeParse(batch({ items: [items.pr.valid, items.pr.valid] }));
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['items', 1], message: 'Report each entity in one item' }),
    ]);
  });

  it('matches a moved ticket by its id, not its key', () => {
    const moved = { kind: 'ticket', facts: { ...ticketFacts, key: 'OPS-7' } };
    const input = batch({ entities: [{ ref: ticketRef, status: 'ok' }], items: [moved] });
    expect(batchSchema.safeParse(input).success).toBe(true);
    const other = { kind: 'ticket', facts: { ...ticketFacts, id: '10043' } };
    expect(
      batchSchema.safeParse(batch({ entities: [{ ref: ticketRef, status: 'ok' }], items: [other] }))
        .success,
    ).toBe(false);
  });

  it('matches a pending ticket request by key before its stable id is known', () => {
    const pending = { kind: 'ticket', trackerId: 'web', key: 'PROJ-123' };
    expect(
      batchSchema.safeParse(
        batch({ entities: [{ ref: pending, status: 'ok' }], items: [items.ticket.valid] }),
      ).success,
    ).toBe(true);
    expect(
      batchSchema.safeParse(
        batch({
          entities: [{ ref: pending, status: 'ok' }],
          items: [{ kind: 'ticket', facts: { ...ticketFacts, key: 'OTHER-1' } }],
        }),
      ).success,
    ).toBe(false);
  });

  it('keeps an optional budget and rejects a negative one', () => {
    const budget = { remaining: 4200, resetAt: '2026-11-01T13:00:00Z' };
    expect(batchSchema.parse(batch({ budget })).budget).toEqual(budget);
    expect(batchSchema.parse(batch({ budget: { ...budget, limit: 5000 } })).budget).toEqual({
      ...budget,
      limit: 5000,
    });
    expect(batchSchema.safeParse(batch({ budget: { ...budget, limit: 0 } })).success).toBe(false);
    expect(batchSchema.parse(batch()).budget).toBeUndefined();
    expect(batchSchema.safeParse(batch({ budget: { ...budget, remaining: -1 } })).success).toBe(
      false,
    );
    expect(batchSchema.safeParse(batch({ budget: { ...budget, used: 1 } })).success).toBe(false);
  });

  it('keeps an optional cursor and rejects an empty one', () => {
    expect(batchSchema.parse(batch({ cursor: 'opaque-1' })).cursor).toBe('opaque-1');
    expect(batchSchema.safeParse(batch({ cursor: '' })).success).toBe(false);
  });

  it('keeps an optional continuation on a PR item and rejects an empty resume', () => {
    const withContinuation = (continuation: unknown): Record<string, unknown> =>
      batch({ items: [{ kind: 'pr', facts: prFacts, continuation }] });
    const first = (input: Record<string, unknown>): unknown => batchSchema.parse(input).items[0];
    expect(first(withContinuation({ resume: 'opaque-1' }))).toMatchObject({
      continuation: { resume: 'opaque-1' },
    });
    expect(first(withContinuation({ resume: null }))).toMatchObject({
      continuation: { resume: null },
    });
    expect(first(withContinuation(null))).toMatchObject({ continuation: null });
    expect(first(batch({ items: [items.pr.valid] }))).not.toHaveProperty('continuation');
    expect(batchSchema.safeParse(withContinuation({ resume: '' })).success).toBe(false);
    expect(batchSchema.safeParse(withContinuation({})).success).toBe(false);
    expect(batchSchema.safeParse(withContinuation({ resume: 'p', page: 2 })).success).toBe(false);
    expect(
      batchSchema.safeParse(
        batch({ items: [{ kind: 'ticket', facts: ticketFacts, continuation: null }] }),
      ).success,
    ).toBe(false);
  });

  it('keeps an optional review rule on a PR item and rejects an unknown key', () => {
    const reviewRule = {
      reviewDecision: 'review_required',
      rule: {
        sources: ['ruleset'],
        approvals: 1,
        codeOwners: false,
        conversationResolution: true,
        requiredChecks: ['ci-ok'],
      },
    };
    const withRule = (value: unknown): Record<string, unknown> =>
      batch({ items: [{ kind: 'pr', facts: prFacts, reviewRule: value }] });
    expect(batchSchema.parse(withRule(reviewRule)).items[0]).toMatchObject({ reviewRule });
    expect(
      batchSchema.parse(withRule({ ...reviewRule, reviewDecision: null })).items[0],
    ).toMatchObject({ reviewRule: { reviewDecision: null } });
    // A rule the token could not read.
    expect(batchSchema.parse(withRule({ ...reviewRule, rule: null })).items[0]).toMatchObject({
      reviewRule: { rule: null },
    });
    expect(batchSchema.parse(batch({ items: [items.pr.valid] })).items[0]).not.toHaveProperty(
      'reviewRule',
    );
    expect(batchSchema.safeParse(withRule({ ...reviewRule, extra: true })).success).toBe(false);
    expect(
      batchSchema.safeParse(withRule({ ...reviewRule, rule: { ...reviewRule.rule, admins: true } }))
        .success,
    ).toBe(false);
    expect(
      batchSchema.safeParse(withRule({ ...reviewRule, reviewDecision: 'APPROVED' })).success,
    ).toBe(false);
    expect(
      batchSchema.safeParse(batch({ items: [{ kind: 'ticket', facts: ticketFacts, reviewRule }] }))
        .success,
    ).toBe(false);
  });

  it('keeps an optional default-branch fact and rejects a malformed one', () => {
    const green = { state: 'green', branch: 'main', sha };
    const red = { ...green, state: 'red', check: 'build', url: 'https://github.com/o/r/runs/1' };
    const parsed = (defaultBranch: unknown): unknown =>
      batchSchema.parse(batch({ defaultBranch })).defaultBranch;
    const rejects = (defaultBranch: unknown): boolean =>
      !batchSchema.safeParse(batch({ defaultBranch })).success;
    expect(parsed(green)).toEqual(green);
    expect(parsed(red)).toEqual(red);
    expect(parsed({ ...red, check: null, url: null })).toEqual({ ...red, check: null, url: null });
    expect(batchSchema.parse(batch()).defaultBranch).toBeUndefined();
    expect(rejects({ ...green, extra: 1 })).toBe(true);
    expect(rejects({ ...green, check: 'build', url: null })).toBe(true);
    expect(rejects({ ...green, state: 'pending' })).toBe(true);
    expect(rejects({ ...green, sha: 'abc1234' })).toBe(true);
    expect(rejects({ ...red, url: 'not a url' })).toBe(true);
    expect(rejects({ ...red, url: 'javascript:alert(1)' })).toBe(true);
    expect(rejects({ ...green, branch: '' })).toBe(true);
  });

  it('keeps an optional mirror on a complete batch only, each task key once', () => {
    const mirror = {
      title: 'Roadmap',
      readiness: [
        { key: 'acme/web#1', state: 'ready' },
        { key: 'acme/web#2', state: 'not_ready' },
      ],
    };
    const rejects = (input: Record<string, unknown>): boolean =>
      !batchSchema.safeParse(input).success;
    expect(batchSchema.parse(batch({ mirror })).mirror).toEqual(mirror);
    expect(batchSchema.parse(batch()).mirror).toBeUndefined();
    expect(rejects(batch({ mirror, complete: false }))).toBe(true);
    expect(
      rejects(
        batch({ mirror: { ...mirror, readiness: [mirror.readiness[0], mirror.readiness[0]] } }),
      ),
    ).toBe(true);
    expect(
      rejects(
        batch({ mirror: { ...mirror, readiness: [{ key: 'acme/web#3', state: 'unknown' }] } }),
      ),
    ).toBe(true);
    expect(rejects(batch({ mirror: { ...mirror, title: '' } }))).toBe(true);
    expect(rejects(batch({ mirror: { ...mirror, projectId: 'PVT_1' } }))).toBe(true);
  });

  it('describes every property', () => {
    const walked = walk(z.toJSONSchema(batchSchema, { io: 'output' }));
    expect(walked.undescribed).toEqual([]);
    expect(walked.open).toEqual([]);
  });
});

describe('AdapterError', () => {
  it('lists the error kinds', () => {
    expect(ADAPTER_ERROR_KINDS).toEqual(['auth', 'config', 'throttled', 'transient']);
  });

  it('carries kind, retryAt and cause', () => {
    const retryAt = new Date('2026-11-01T12:15:00Z');
    const cause = new Error('quota spent');
    const error = new AdapterError('throttled', 'GitHub quota spent', { retryAt, cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ kind: 'throttled', retryAt, cause, name: 'AdapterError' });
    expect(error.message).toBe('GitHub quota spent');
  });

  it('leaves retryAt and cause unset when not given', () => {
    const error = new AdapterError('auth', 'Token rejected');
    expect(error.retryAt).toBeUndefined();
    expect(error.code).toBeUndefined();
    expect(error).not.toHaveProperty('cause');
  });

  it('carries a mirror failure code, each with a meaning and a fix', () => {
    const error = new AdapterError('config', 'No field Status', { code: 'mirror_field_not_found' });
    expect(error).toMatchObject({ kind: 'config', code: 'mirror_field_not_found' });
    expect(Object.keys(MIRROR_FAILURES)).toEqual([...MIRROR_FAILURE_CODES]);
    for (const { meaning, fix } of Object.values(MIRROR_FAILURES)) {
      expect(meaning).not.toBe('');
      expect(fix.length).toBeLessThanOrEqual(300);
    }
  });
});

const minimal = {
  id: 'spur',
  intervalMs: 15_000,
  poll: (): Promise<Batch> =>
    Promise.resolve({
      source: 'spur',
      observedAt: '2026-11-01T12:00:00Z',
      complete: true,
      items: [],
      entities: [],
    }),
};
type Minimal = typeof minimal;

it('accepts a minimal adapter', () => {
  expectTypeOf(minimal).toExtend<Adapter>();
  expectTypeOf<Omit<Minimal, 'id'>>().not.toExtend<Adapter>();
  expectTypeOf<Omit<Minimal, 'intervalMs'>>().not.toExtend<Adapter>();
  expectTypeOf<Omit<Minimal, 'poll'>>().not.toExtend<Adapter>();
});

it('accepts an optional pollPr of the port shape', () => {
  type PollPr = (ref: PrEntityRef, ctx: { signal: AbortSignal }) => Promise<Batch>;
  type HeldPollPr = (
    ref: PrEntityRef,
    ctx: Pick<PollContext, 'signal' | 'feedbackCursors' | 'continuations'>,
  ) => Promise<Batch>;
  expectTypeOf<Minimal & { pollPr: PollPr }>().toExtend<Adapter>();
  expectTypeOf<Minimal & { pollPr: HeldPollPr }>().toExtend<Adapter>();
  expectTypeOf<Minimal & { pollPr: (ref: string) => Promise<Batch> }>().not.toExtend<Adapter>();
});

describe('PrPoller', () => {
  it('lists the on-demand error kinds', () => {
    expect(POLL_PR_ERROR_KINDS).toEqual([
      'unknown_source',
      'unsupported',
      'blind',
      'timeout',
      'failed',
      'stopped',
    ]);
  });

  it('derives every error kind from the list', () => {
    expectTypeOf<PollPrError['kind']>().toEqualTypeOf<PollPrErrorKind>();
  });

  it('accepts a minimal poller', () => {
    const poller = {
      pollPr: (): Promise<PollPrResult> =>
        Promise.resolve({ ok: false, error: { kind: 'unsupported', message: 'no' } }),
    };
    expectTypeOf(poller).toExtend<PrPoller>();
    expectTypeOf({ pollPr: () => Promise.resolve(1) }).not.toExtend<PrPoller>();
  });
});

describe('obligation ids', () => {
  const source = readFileSync(join(root, 'packages/contracts/src/adapters.ts'), 'utf8');

  it('lists A1-A11 in order, each once, in the Adapter TSDoc', () => {
    const ids = [...source.matchAll(/^\s*\*\s+- (A\d+):/gm)].map((match) => match[1]);
    expect(ids).toEqual(Array.from({ length: 11 }, (_, i) => `A${String(i + 1)}`));
  });

  it('keeps the cursor and completeness out of an on-demand batch in A9', () => {
    const a9 = source.slice(source.indexOf('- A9:'), source.indexOf('- A10:'));
    expect(a9).toContain('cursor');
    expect(a9).toContain('complete');
    expect(a9).toContain('continuation');
  });

  it('keeps the held history resume opaque to core in A10', () => {
    const start = source.indexOf('- A10:');
    const a10 = source.slice(start, source.indexOf('- A11:'));
    expect(a10).toContain('continuation');
    expect(a10).toContain('never parses');
    expect(a10).toContain('feedbackComplete');
  });

  it('states the 404 rule in A4', () => {
    const a4 = source.slice(source.indexOf('- A4:'), source.indexOf('- A5:'));
    expect(a4).toContain('not_found');
    expect(a4).toContain('vanished');
  });
});

// Core's code, not its tests: core tests drive the gateway conformance harness, whose fault
// controls are named after platform behaviour.
const scanned = ['packages/contracts', 'packages/core/src'];
const skipped = new Set(['node_modules', 'dist', 'coverage']);
const wireTerms =
  /rateLimit(?!ResetAt)|pageInfo|startCursor|endCursor|hasPreviousPage|nextPageToken|statusCheckRollup/i;

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skipped.has(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

describe('state probes and usage', () => {
  it('accepts unchanged closed probes without weakening normal entity coverage', () => {
    const ref = { kind: 'pr', repo: 'acme/web', number: 42 };
    expect(
      batchSchema.safeParse(batch({ prProbes: [{ ref, status: 'closed' }], usage: { points: 3 } }))
        .success,
    ).toBe(true);
    expect(
      batchSchema.safeParse(
        batch({ entities: [{ ref, status: 'ok' }], prProbes: [{ ref, status: 'closed' }] }),
      ).success,
    ).toBe(false);
    expect(batchSchema.safeParse(batch({ usage: { points: -1 } })).success).toBe(false);
  });
});

describe('no wire formats', () => {
  it('flags wire terms and leaves neutral words alone', () => {
    for (const term of ['X-RateLimit-Reset', 'pageInfo', 'startCursor', 'hasPreviousPage'])
      expect(term).toMatch(wireTerms);
    for (const word of ['cursor', 'retryAt', 'throttled', 'feedbackCursors', 'rateLimitResetAt'])
      expect(word).not.toMatch(wireTerms);
  });

  it('keeps wire terms out of the contracts and core', () => {
    const files = scanned
      .flatMap((dir) => filesUnder(join(root, dir)))
      .filter((file) => file !== ownFile);
    expect(files.length).toBeGreaterThanOrEqual(2);
    const hits = files
      .filter((file) => wireTerms.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file));
    expect(hits).toEqual([]);
  });
});

describe('ordered session transitions', () => {
  const edge = {
    position: 'opaque-1',
    session: 'worker-1',
    spurProject: 'demo',
    at: '2026-11-01T12:00:00Z',
    links: {},
    dimension: 'health',
    from: 'working',
    to: 'rate_limited',
    rateLimitResetAt: '2026-11-01T13:00:00Z',
  };
  it('allows repeated session identities but rejects repeated positions and wire fields', () => {
    expect(
      batchSchema.safeParse(
        batch({ sessionTransitions: [edge, { ...edge, position: 'opaque-2', to: 'working' }] }),
      ).success,
    ).toBe(true);
    expect(batchSchema.safeParse(batch({ sessionTransitions: [edge, edge] })).success).toBe(false);
    expect(
      batchSchema.safeParse(batch({ sessionTransitions: [{ ...edge, kind: 'state' }] })).success,
    ).toBe(false);
    expect(batchSchema.safeParse(batch()).success).toBe(true);
  });
});

describe('session sources', () => {
  const adapters = {
    spur: { baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 },
    github: { intervalMs: 60_000 },
    githubIssues: { intervalMs: 120_000 },
    jira: { intervalMs: 120_000 },
  };

  it('lists the one Spur session source with its address and interval', () => {
    const only = { id: 'spur', baseUrl: 'http://127.0.0.1:4310/spur/', intervalMs: 20_000 };
    expect(sessionSources({ adapters })).toEqual([only]);
    expect(sessionSource({ adapters }, 'spur')).toEqual(only);
    expect(sessionSource({ adapters }, 'jira:p')).toBeUndefined();
  });

  it('tells session sources from tracker and pull request sources', () => {
    expect(isSessionSource('spur')).toBe(true);
    for (const id of ['github:p:o/r', 'jira:p', 'github-issues:p:o/r', 'github-project:p:o/1']) {
      expect(isSessionSource(id)).toBe(false);
    }
  });
});
