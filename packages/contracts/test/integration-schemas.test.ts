import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  EVENT_KINDS,
  INTEGRATION_HISTORY_KINDS,
  INTEGRATION_OPERATIONS,
  OPERATIONS,
  TOKEN_REQUEST_LIMITS,
  eventPayloadSchemas,
  integrationPrFactsSchema,
  integrationTokenRequestSchema,
  parseActorId,
  prFactsSchema,
  tokenRequestSchema,
} from '../src/index.ts';
import { INTEGRATION_OUTPUT_FIELDS } from './integration-fields.ts';
import { type JsonObject, isObject, walk } from './json-schema-walk.ts';

const at = '2026-01-05T09:30:00.000Z';
const sha = 'a'.repeat(40);
const url = 'https://github.com/example-org/web/pull/7';
const identity = { key: 'PROJ-1', project: 'web', column: 'review' };
const approvals = [{ author: 'alice', sha, onHead: true }];
const prSummary = {
  repo: 'example-org/web',
  number: 7,
  checks: { pass: 1, fail: 0, pending: 0 },
  mergeable: 'mergeable',
  threads: { unresolved: 0, total: 1 },
  reviewsOnHead: { approved: ['alice'], changesRequested: [] },
  draft: false,
  factAt: at,
  unconfirmed: false,
  approvals,
};
const prFacts = {
  repo: 'example-org/web',
  number: 7,
  url,
  title: 'Work',
  author: 'octocat',
  headSha: sha,
  headBranch: 'work',
  state: 'open',
  draft: false,
  mergeable: 'mergeable',
  mergeState: 'clean',
  requiredChecks: [],
  checks: [{ name: 'ci', state: 'success', completedAt: at }],
  reviews: [],
  reviewThreads: [],
  reviewRequests: [],
  updatedAt: at,
};
const review = {
  owner: 'agent',
  enteredAt: at,
  round: 1,
  due: null,
  waitsSince: null,
  headMoved: false,
  verdict: null,
};
const turn = {
  id: 'T4',
  column: 'review',
  addressee: 'orchestrator:review',
  at,
  takenAt: null,
  closedAt: null,
  outcome: null,
  head: sha,
};
const why = {
  waitsFor: { kind: 'turn', text: 'Review turn T4', actor: 'orchestrator:review' },
  column: 'review',
  dispatcher: 'on',
  holds: [],
  pendingSubmit: { sha, until: at, text: 'submit pending confirmation of aaaaaaa' },
  submittedWithoutCommit: { turn: 'T3', at },
  gates: [{ column: 'dev', enabled: true, ok: true, blockedIn: null, conditions: [] }],
  checksWaivedBy: null,
  moves: [{ at, kind: 'task_moved', from: 'dev', to: 'review', reason: 'gate_passed', gate: [] }],
  alsoOn: [{ task: 'PROJ-2', text: 'PR example-org/web#7 is also on the dev task PROJ-2' }],
  waiting: [{ reason: 'checks_pending', head: sha, text: 'waiting for CI' }],
};

const compactRow = {
  ...identity,
  turn: { id: 'T4', column: 'review', head: sha },
  prSummary: [prSummary],
  links: { prs: [{ repo: 'example-org/web', number: 7, url }] },
};
const status = {
  tasks: [{ ...compactRow, prs: [prFacts], review }],
  sources: [
    {
      source: 'jira:web',
      project: 'web',
      observedAt: at,
      lastCompleteAt: null,
      stale: false,
      warmingUp: true,
    },
  ],
  daemon: { version: '1.0.0' },
};
const round = {
  number: 1,
  turn: 'T4',
  head: sha,
  startedBy: 'request',
  startedAt: at,
  endedAt: at,
  outcome: 'submitted',
  report: {
    verdict: 'approve',
    sha,
    p1: 0,
    p2: 0,
    p3: 1,
    note: 'Small style remark.',
    reviewId: '1',
    url,
    late: false,
    at,
  },
};
const task = {
  task: identity,
  submission: {
    column: 'dev',
    sha,
    at,
    basis: 'tested',
    from: null,
    testedOrigin: null,
    pending: false,
    voided: false,
  },
  links: [{ ref: 'example-org/web#7', state: 'open', approvals }],
  prFacts: [
    { repo: 'example-org/web', number: 7, facts: prFacts, summary: prSummary },
    { repo: 'example-org/web', number: 8, facts: null, summary: null },
  ],
  turn,
  turns: [{ ...turn, id: 'T3', takenAt: at, closedAt: at, outcome: 'submitted' }],
  rounds: [round],
  ownReviews: [{ state: 'approved', head: sha, at, url }],
  missingRounds: [1],
  why,
};
const history = { task: identity, events: [{ at, kind: 'turn_taken', summary: 'Turn T4 taken' }] };

const statusOutput = INTEGRATION_OPERATIONS['status.get'].output;
const taskOutput = INTEGRATION_OPERATIONS['task.get'].output;
const historyOutput = INTEGRATION_OPERATIONS['task.history'].output;

describe('integration operations', () => {
  it('lists exactly the operations with the integration grant', () => {
    const ids = ['status.get', 'task.get', 'task.history'];
    expect(Object.keys(INTEGRATION_OPERATIONS)).toEqual(ids);
    expect(
      OPERATIONS.filter(
        ({ grants }) => grants !== 'any' && grants.some(({ grant }) => grant === 'integration'),
      ).map(({ id, kind }) => [id, kind]),
    ).toEqual(ids.map((id) => [id, 'query']));
  });

  it.each(Object.entries(INTEGRATION_OPERATIONS))(
    'closes every object and describes every property of %s',
    (_id, { input, output }) => {
      for (const schema of [
        z.toJSONSchema(input, { io: 'input' }),
        z.toJSONSchema(output, { io: 'output' }),
      ]) {
        expect(walk(schema)).toMatchObject({ open: [], undescribed: [], opaque: [] });
      }
    },
  );

  it.each(Object.entries(INTEGRATION_OPERATIONS))(
    'answers %s with the pinned fields only, nested ones included',
    (id, { output }) => {
      const pinned = INTEGRATION_OUTPUT_FIELDS[id as keyof typeof INTEGRATION_OPERATIONS];
      const paths = walk(z.toJSONSchema(output, { io: 'output' })).properties.map(
        ({ path }) => path,
      );
      expect(
        {
          added: paths.filter((path) => !pinned.includes(path)),
          removed: pinned.filter((path) => !paths.includes(path)),
        },
        `An external integration reads every field of ${id}. For an added one decide: let integrations read it (no session or block id, given reason or other project in it), name it in docs/integrations.md and add its path to test/integration-fields.ts; or omit it in src/ops/integration-schemas.ts and leave it out in core's integration-views.ts.`,
      ).toEqual({ added: [], removed: [] });
    },
  );

  it('takes only the listed inputs', () => {
    const names = Object.entries(INTEGRATION_OPERATIONS).map(([id, { input }]) => [
      id,
      Object.keys(input.shape).sort(),
    ]);
    expect(names).toEqual([
      ['status.get', ['detail', 'project']],
      ['task.get', ['detail', 'includePrFacts', 'task', 'why']],
      ['task.history', ['task']],
    ]);
    const { input } = INTEGRATION_OPERATIONS['task.get'];
    const all = { task: 'PROJ-1', why: true, detail: true, includePrFacts: true };
    expect(input.safeParse(all).success).toBe(true);
    expect(input.safeParse({ ...all, refresh: false }).success).toBe(false);
  });

  it('keeps every listed field of a full answer', () => {
    expect(statusOutput.parse(status)).toEqual(status);
    expect(taskOutput.parse(task)).toEqual(task);
    expect(historyOutput.parse(history)).toEqual(history);
  });

  it('accepts a compact status row and a bare task', () => {
    const bareRow = { ...compactRow, turn: null, prSummary: null };
    expect(statusOutput.safeParse({ ...status, tasks: [bareRow] }).success).toBe(true);
    const bare = { task: identity, submission: null, links: [], turn: null };
    expect(taskOutput.parse(bare)).toEqual(bare);
  });

  it('names a task by key, project and column only', () => {
    for (const { task: schema } of [taskOutput.shape, historyOutput.shape]) {
      expect(Object.keys(schema.shape)).toEqual(['key', 'project', 'column']);
    }
  });

  it.each<[string, z.ZodType, unknown]>([
    ['a status host', statusOutput, { ...status, host: null }],
    ['a status flow', statusOutput, { ...status, tasks: [{ ...status.tasks[0], flow: 'dev' }] }],
    ['a daemon start', statusOutput, { ...status, daemon: { version: '1', startedAt: at } }],
    ['a source without project', statusOutput, withSource({ project: null })],
    ['a source message', statusOutput, withSource({ message: null })],
    ['task blocks', taskOutput, { ...task, blocks: [] }],
    ['a turn reason', taskOutput, { ...task, turn: { ...turn, reason: 'x' } }],
    ['a submission reason', taskOutput, withSubmission({ reason: null })],
    ['a link kind', taskOutput, { ...task, links: [{ kind: 'pr', ref: 'a/b#1' }] }],
    ['ticket keys in PR facts', taskOutput, withLinkedFacts({ ticketKeys: ['OTHER-1'] })],
    ['how a PR was found', taskOutput, withLinkedFacts({ foundBy: 'author' })],
    ['request events in PR facts', taskOutput, withLinkedFacts({ requestEvents: [] })],
    ['own reviews in PR facts', taskOutput, withLinkedFacts({ ownReviews: [] })],
    ['a hold', taskOutput, { ...task, why: { ...why, heldBy: ['B1'] } }],
    ['a why turn', taskOutput, { ...task, why: { ...why, turn: null } }],
    ['a move text', taskOutput, withMove({ text: null })],
    ['a move actor', taskOutput, withMove({ actor: 'operator' })],
    ['a close reason', taskOutput, withClose({ reason: 'x' })],
    ['a history actor', historyOutput, withEvent({ actor: 'operator' })],
    ['an unlisted kind', historyOutput, withEvent({ kind: 'comment_added' })],
  ])('refuses %s', (_name, schema, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });

  it('has no field for a session, block, comment or actor anywhere', () => {
    const names = Object.values(INTEGRATION_OPERATIONS).flatMap(({ output }) =>
      walk(z.toJSONSchema(output, { io: 'output' })).properties.map(({ name }) => name),
    );
    for (const name of ['sessions', 'blocks', 'block', 'heldBy', 'hold', 'taken', 'ticket'])
      expect(names).not.toContain(name);
    const { actor } = whyWaitsFor();
    expect(JSON.stringify(actor)).not.toContain('agent:');
  });
});

function withSource(extra: object) {
  return { ...status, sources: [{ ...status.sources[0], ...extra }] };
}
function withLinkedFacts(extra: object) {
  return { ...task, prFacts: [{ ...task.prFacts[0], facts: { ...prFacts, ...extra } }] };
}
function withSubmission(extra: object) {
  return { ...task, submission: { ...task.submission, ...extra } };
}
function withMove(extra: object) {
  return { ...task, why: { ...why, moves: [{ ...why.moves[0], ...extra }] } };
}
function withClose(extra: object) {
  const submittedWithoutCommit = { ...why.submittedWithoutCommit, ...extra };
  return { ...task, why: { ...why, submittedWithoutCommit } };
}
function withEvent(extra: object) {
  return { ...history, events: [{ ...history.events[0], ...extra }] };
}
/** The JSON Schema properties of `why.waitsFor`. */
function whyWaitsFor(): JsonObject {
  const node = walk(z.toJSONSchema(taskOutput)).properties.find(
    ({ path }) => path === '.why.waitsFor',
  )?.node['properties'];
  if (!isObject(node)) throw new Error('Missing why.waitsFor');
  return node;
}

describe('integration history kinds', () => {
  it('lists 13 journal kinds, once each', () => {
    expect(INTEGRATION_HISTORY_KINDS).toHaveLength(13);
    expect(new Set(INTEGRATION_HISTORY_KINDS).size).toBe(13);
    for (const kind of INTEGRATION_HISTORY_KINDS) expect(EVENT_KINDS).toContain(kind);
  });
});

describe('token event payloads', () => {
  it.each([
    'token_requested',
    'token_approved',
    'token_denied',
    'token_expired',
    'token_revoked',
  ] as const)('%s takes the kind and projects of an integration token only', (kind) => {
    const schema = eventPayloadSchemas[kind];
    const payload = { name: 'review-watch', kind: 'integration', projects: ['web'] };
    expect(schema.parse(payload)).toEqual(payload);
    expect(schema.parse({ name: 'desk' })).toEqual({ name: 'desk' });
    expect(schema.safeParse({ ...payload, kind: 'operator' }).success).toBe(false);
  });
});

describe('integration PR facts', () => {
  it('leaves out exactly the four fields that follow the last polling project', () => {
    const left = Object.keys(integrationPrFactsSchema.shape);
    expect(Object.keys(prFactsSchema.shape).filter((name) => !left.includes(name))).toEqual([
      'requestEvents',
      'ownReviews',
      'foundBy',
      'ticketKeys',
    ]);
    expect(integrationPrFactsSchema.parse(prFacts)).toEqual(prFacts);
    expect(integrationPrFactsSchema.safeParse({ ...prFacts, ticketKeys: [] }).success).toBe(false);
  });
});

describe('token requests', () => {
  const operator = {
    name: 'review-watch',
    folder: 'workspace/desk',
    host: 'desk',
    hash: 'b'.repeat(64),
  };
  const integration = { kind: 'integration', ...operator, projects: ['web', 'api'] };
  const firstPath = (input: unknown) =>
    integrationTokenRequestSchema.safeParse(input).error?.issues[0]?.path[0];

  it('keeps the operator body strict', () => {
    expect(tokenRequestSchema.parse(operator)).toEqual(operator);
    for (const extra of [{ kind: 'integration' }, { projects: ['web'] }, { validUntil: at }])
      expect(tokenRequestSchema.safeParse({ ...operator, ...extra }).success).toBe(false);
  });

  it.each([undefined, at, '2026-01-05T09:30:00+02:00'])(
    'accepts an integration body with validUntil %j',
    (validUntil) => {
      const body = validUntil === undefined ? integration : { ...integration, validUntil };
      expect(integrationTokenRequestSchema.parse(body)).toEqual(body);
    },
  );

  it.each<[string, object]>([
    ['kind', { kind: 'operator' }],
    ['name', { name: 'a b' }],
    ['name', { name: 'x'.repeat(TOKEN_REQUEST_LIMITS.name + 1) }],
    ['folder', { folder: ' ' }],
    ['host', { host: undefined }],
    ['hash', { hash: 'short' }],
    ['projects', { projects: undefined }],
    ['projects', { projects: [] }],
    ['projects', { projects: ['web', 'web'] }],
    ['projects', { projects: [''] }],
    ['validUntil', { validUntil: '2026-01-05T09:30:00' }],
    ['validUntil', { validUntil: 'tomorrow' }],
  ])('names %s as the failing field of %j', (field, extra) => {
    expect(firstPath({ ...integration, ...extra })).toBe(field);
  });

  it('refuses an unknown key', () => {
    expect(integrationTokenRequestSchema.safeParse({ ...integration, extra: 1 }).success).toBe(
      false,
    );
  });

  it('accepts as a name exactly what an integration actor ID can hold', () => {
    const { name } = tokenRequestSchema.shape;
    for (const text of ['a', 'A.b_c-1', 'x'.repeat(64), 'x'.repeat(65), '', 'a/b', 'a b'])
      expect(parseActorId(`integration:${text}`) !== null, text).toBe(name.safeParse(text).success);
  });
});
