import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ERRORS,
  GRANTS,
  type Grant,
  OPERATIONS,
  type SchemaRole,
  buildCatalogSnapshot,
  type ServerErrorCode,
  commentSchema,
  errorCodeOf,
  prFactsSchema,
  roleCanUseOperation,
} from '../src/index.ts';
import { browserOperations, taskGetOutputSchema } from '../src/browser.ts';
import { inboxEntrySchema, inboxHandledSchema } from '../src/ops/inbox-schemas.ts';
import { defineOperation } from '../src/ops/define.ts';
import { SCHEMA_ROLES } from '../src/ops/schema-get-schema.ts';
import { linkViewSchema, statusTaskSchema } from '../src/ops/schemas.ts';
import { prSummarySchema } from '../src/ops/turn-schemas.ts';
import { catalogSnapshotBody, catalogVersion } from '../src/ops/snapshot.ts';
import { type JsonObject, isObject, walk } from './json-schema-walk.ts';

const schemas = OPERATIONS.map((op) => ({
  op,
  input: z.toJSONSchema(op.input, { io: 'input' }),
  output: z.toJSONSchema(op.output, { io: 'output' }),
}));

describe('operator inbox URLs', () => {
  const entry = {
    id: 'I1',
    project: '_board',
    kind: 'board_observation',
    severity: 'failure',
    text: 'Run failed',
    at: '2026-11-04T08:00:00.000Z',
    task: null,
  };
  it.each([inboxEntrySchema, inboxHandledSchema])(
    'accepts omission and HTTP(S) in the shared entry schema',
    (schema) => {
      const value = { ...entry, ...(schema === inboxHandledSchema ? { handledAt: entry.at } : {}) };
      expect(schema.parse(value)).not.toHaveProperty('url');
      for (const url of [
        'http://example.test/run',
        'https://example.test/run',
        'HTTPS://example.test/run',
      ]) {
        expect(schema.parse({ ...value, url })).toMatchObject({ url });
      }
      for (const url of ['', '/relative', 'ftp://example.test/run', 'javascript:alert(1)']) {
        expect(schema.safeParse({ ...value, url }).success, url).toBe(false);
      }
      const output = {
        items: [{ ...entry, url: 'https://example.test/run' }],
        handled: [{ ...entry, url: 'http://example.test/run', handledAt: entry.at }],
      };
      expect(browserOperations['inbox.operator'].output.parse(output)).toEqual(output);
      expect(OPERATIONS.find((op) => op.id === 'inbox.operator')?.output.parse(output)).toEqual(
        output,
      );
    },
  );
});

/** The top-level object branches of an input: one, or one per union member. */
function inputBranches(input: JsonObject): JsonObject[] {
  const oneOf = input['oneOf'];
  return Array.isArray(oneOf) ? oneOf.filter(isObject) : [input];
}

function propertyNames(branch: JsonObject): string[] {
  return isObject(branch['properties']) ? Object.keys(branch['properties']) : [];
}

/** The `mode` constant of a union branch, or undefined for a branch without one. */
function branchMode(branch: JsonObject): string | undefined {
  const mode = isObject(branch['properties']) ? branch['properties']['mode'] : undefined;
  return isObject(mode) && typeof mode['const'] === 'string' ? mode['const'] : undefined;
}

describe('schema walker', () => {
  it('flags a missing description and passes a described one', () => {
    const bare = z.toJSONSchema(z.strictObject({ a: z.string() }));
    const described = z.toJSONSchema(z.strictObject({ a: z.string().describe('A.') }));
    expect(walk(bare).undescribed).toEqual(['.a']);
    expect(walk(described).undescribed).toEqual([]);
  });

  it('flags a loose object and records an opaque payload without descending', () => {
    const loose = z.toJSONSchema(z.looseObject({ a: z.string().describe('A.') }));
    expect(walk(loose).open).toEqual(['']);
    const payload = z.toJSONSchema(
      z.strictObject({ p: z.record(z.string(), z.unknown()).describe('P.') }),
    );
    expect(walk(payload)).toMatchObject({ open: [], undescribed: [], opaque: ['.p'] });
  });
});

describe('catalog', () => {
  it('requires a described nullable UTC column entry timestamp on status rows only', () => {
    const field = statusTaskSchema.shape.columnEnteredAt;
    for (const value of ['2026-11-04T08:00:00.000Z', null])
      expect(field.safeParse(value).success).toBe(true);
    for (const value of [undefined, 'yesterday', '2026-11-04T08:00:00+02:00'])
      expect(field.safeParse(value).success).toBe(false);
    const schema = z.toJSONSchema(statusTaskSchema);
    expect(schema.required).toContain('columnEnteredAt');
    const property = schema.properties?.['columnEnteredAt'];
    if (!isObject(property)) throw new Error('Missing column entry schema');
    expect(property['description']).toContain('original add');
  });
  it('keeps the optional submission pendingUntil on status rows only', () => {
    const submission = {
      column: 'dev',
      sha: 'a'.repeat(40),
      at: '2026-11-04T08:00:00.000Z',
      basis: 'tested',
      from: null,
      testedOrigin: null,
      reason: null,
      pending: true,
      voided: false,
    };
    const pendingUntil = '2026-11-04T08:30:00.000Z';
    for (const field of [statusTaskSchema.shape.submission, statusTaskSchema.shape.qaSubmission]) {
      expect(field.parse({ ...submission, pendingUntil })).toEqual({ ...submission, pendingUntil });
      expect(field.parse(submission)).not.toHaveProperty('pendingUntil');
      expect(field.safeParse({ ...submission, pendingUntil: 'soon' }).success).toBe(false);
    }
    const inTask = taskGetOutputSchema.shape.submission;
    expect(inTask.parse(submission)).toEqual(submission);
    expect(inTask.safeParse({ ...submission, pendingUntil }).success).toBe(false);
  });
  it('lists optional approvals on status prSummary and task.get PR links', () => {
    const summary = statusTaskSchema.shape.prSummary.unwrap().element;
    const link = linkViewSchema;
    const approvals = [
      {
        author: 'alice',
        sha: 'a'.repeat(40),
        onHead: false,
        commitsAfter: 1,
        changedAfter: ['back/', 'docs/'],
        watchedAfter: ['back/'],
      },
      { author: 'bob', sha: 'b'.repeat(40), onHead: false, notCounted: 'history_rewritten' },
      { author: 'carol', sha: 'c'.repeat(40), onHead: false },
      {
        author: 'dave',
        sha: 'd'.repeat(40),
        onHead: true,
        commitsAfter: 0,
        changedAfter: [],
        watchedAfter: [],
      },
    ];
    const field = summary.shape.approvals;
    expect(field.parse(approvals)).toEqual(approvals);
    expect(field.parse(undefined)).toBeUndefined();
    expect(link.shape.approvals.parse(approvals)).toEqual(approvals);
    for (const bad of [
      { ...approvals[2], notCounted: 'throttled' },
      { ...approvals[2], sha: 'short' },
      { ...approvals[2], extra: true },
      { sha: 'a'.repeat(40), onHead: false },
    ])
      expect(field.safeParse([bad]).success, JSON.stringify(bad)).toBe(false);
  });
  it('keeps the optional merged or closed state on status prSummary only', () => {
    const rows = browserOperations['status.get'].output.shape.tasks.element;
    const summary = rows.shape.prSummary.unwrap().element;
    const inTask = taskGetOutputSchema.shape.prFacts.unwrap().element.shape.summary;
    const base = {
      repo: 'acme/web',
      number: 7,
      checks: { pass: 1, fail: 0, pending: 0 },
      mergeable: 'mergeable',
      threads: { unresolved: 0, total: 0 },
      reviewsOnHead: { approved: [], changesRequested: [] },
      draft: false,
      factAt: '2026-11-04T08:00:00.000Z',
      unconfirmed: false,
    };
    for (const state of ['merged', 'closed'])
      expect(summary.parse({ ...base, state })).toEqual({ ...base, state });
    expect(summary.parse(base)).not.toHaveProperty('state');
    for (const state of ['open', 'draft'])
      expect(summary.safeParse({ ...base, state }).success, state).toBe(false);
    expect(inTask.parse(base)).toEqual(base);
    expect(inTask.safeParse({ ...base, state: 'merged' }).success).toBe(false);
  });
  it('defaults web off and exposes exactly the screen reads and twelve operator writes', () => {
    expect(
      OPERATIONS.filter((op) => op.web !== null)
        .map((op) => op.id)
        .sort(),
    ).toEqual([
      'block.answer',
      'block.followup',
      'block.get',
      'columns.describe',
      'comment.add',
      'config.get',
      'inbox.ack',
      'inbox.get',
      'inbox.operator',
      'item.close',
      'review.round',
      'review.take',
      'status.get',
      'task.get',
      'task.history',
      'task.move',
      'task.order',
      'task.return',
      'task.submit',
      'task.wait',
    ]);
    expect(
      OPERATIONS.filter((op) => op.kind === 'mutation' && op.web !== null)
        .map((op) => op.id)
        .sort(),
    ).toEqual([
      'block.answer',
      'block.followup',
      'comment.add',
      'inbox.ack',
      'item.close',
      'review.round',
      'review.take',
      'task.move',
      'task.order',
      'task.return',
      'task.submit',
      'task.wait',
    ]);
    expect(OPERATIONS.find((op) => op.id === 'schema.get')?.web).toBeNull();
    expect(catalogSnapshotBody(OPERATIONS).operations.every((op) => Object.hasOwn(op, 'web'))).toBe(
      true,
    );
  });

  it('binds every browser operation to its web catalog op and shares browser schemas', () => {
    for (const browserOp of Object.values(browserOperations)) {
      const op = OPERATIONS.find((candidate) => candidate.id === browserOp.id);
      expect(op?.web, browserOp.id).not.toBeNull();
      expect(op?.kind, browserOp.id).toBe(browserOp.kind);
      expect(op?.input, browserOp.id).toBe(browserOp.input);
      expect(op?.output, browserOp.id).toBe(browserOp.output);
    }
  });

  it('pins the explicit configuration output field allowlist', () => {
    const schema = schemas.find(({ op }) => op.id === 'config.get')?.output;
    expect(walk(schema).properties.map(({ path }) => path)).toMatchInlineSnapshot(`
      [
        ".projects",
        ".projects[].id",
        ".projects[].columns",
        ".projects[].columns[].id",
        ".projects[].columns[].executor",
        ".projects[].columns[].executor.kind",
        ".projects[].columns[].executor.name",
        ".projects[].columns[].notify",
        ".projects[].columns[].notify|0.kind",
        ".projects[].columns[].notify|0.name",
        ".projects[].columns[].notify|0.active",
        ".projects[].columns[].group",
        ".projects[].columns[].source",
        ".projects[].columns[].source|0.kind",
        ".projects[].columns[].source|1.kind",
        ".projects[].columns[].source|1.tracker",
        ".projects[].columns[].source|1.name",
        ".projects[].columns[].source|1.project",
        ".projects[].columns[].source|1.field",
        ".projects[].columns[].source|1.value",
        ".projects[].columns[].source|1.health",
        ".projects[].columns[].source|1.readAt",
        ".projects[].columns[].source|1.error",
        ".projects[].columns[].source|1.error.code",
        ".projects[].columns[].source|1.error.message",
        ".projects[].columns[].quietTurnAfterMs",
        ".projects[].columns[].noRecipientAfterMs",
        ".projects[].columns[].quietAfterMs",
        ".projects[].dispatcher",
        ".projects[].dispatcher.mode",
        ".projects[].flows",
        ".projects[].flows[].id",
        ".projects[].flows[].mode",
        ".projects[].spurProjects",
        ".projects[].spurProjects[].name",
        ".projects[].spurProjects[].role",
        ".projects[].spurProjects[].displayName",
        ".projects[].ticketBrowseBase",
        ".projects[].checksGate",
        ".projects[].operatorGithubLogin",
        ".web",
        ".web.publicOrigin",
        ".web.spurUiOrigin",
      ]
    `);
  });

  it('requires one link target mode and a reason', () => {
    for (const id of ['link.add', 'link.remove']) {
      const operation = OPERATIONS.find((entry) => entry.id === id);
      if (operation === undefined) throw new Error(`Missing ${id}`);
      for (const input of [
        { mode: 'pr', pr: 'https://github.com/example/web/pull/7' },
        { mode: 'session', session: 'web-7' },
        { mode: 'ticket', ticket: 'PROJ-456' },
      ]) {
        expect(
          operation.input.safeParse({ task: 'PROJ-123', reason: 'Correction.', ...input }).success,
        ).toBe(true);
        expect(operation.input.safeParse({ task: 'PROJ-123', ...input }).success).toBe(false);
      }
      expect(
        operation.input.safeParse({
          mode: 'pr',
          task: 'PROJ-123',
          pr: 'https://github.com/example/web/pull/7',
          session: 'web-7',
          reason: 'Correction.',
        }).success,
      ).toBe(false);
      expect(operation.cli.args).toEqual(['task']);
      expect(operation.cli.modes?.map(({ flag }) => flag)).toEqual([
        '--pr',
        '--session',
        '--ticket',
      ]);
    }
  });

  it('task.move binds --correct and excludes Done', () => {
    const operation = OPERATIONS.find((entry) => entry.id === 'task.move');
    if (operation === undefined) throw new Error('Missing task.move');
    const input = { mode: 'correct', task: 'PROJ-123', column: 'dev', reason: 'Wrong PR.' };
    expect(operation.input.safeParse(input).success).toBe(true);
    expect(operation.input.safeParse({ ...input, column: 'done' }).success).toBe(false);
    expect(operation.cli.args).toEqual(['task', 'column']);
    expect(operation.cli.modes).toEqual([
      { mode: 'manual', flag: '--manual', value: null },
      { mode: 'correct', flag: '--correct', value: null },
    ]);
    expect(operation.cli.defaultMode).toBe('manual');
    expect(operation.explicitKeyModes).toEqual(['manual']);
    const reason = '  literal\r\n\t<script> & *text*  ';
    expect(operation.input.parse({ ...input, mode: 'manual', column: 'done', reason })).toEqual({
      ...input,
      mode: 'manual',
      column: 'done',
      reason,
    });
    for (const reason of ['', ' \t\r\n', 'x'.repeat(20_001)])
      expect(operation.input.safeParse({ ...input, mode: 'manual', reason }).success).toBe(false);
    expect(
      operation.input.safeParse({ ...input, mode: 'manual', reason: 'x'.repeat(20_000) }).success,
    ).toBe(true);
  });

  it('shows a separate ticket link in task detail without changing the task view', () => {
    const operation = OPERATIONS.find((entry) => entry.id === 'task.get');
    if (operation === undefined) throw new Error('Missing task.get');
    expect(
      operation.output.safeParse({
        task: { key: 'PROJ-123', project: 'web', column: 'dev', membership: 'active' },
        turn: null,
        links: [{ kind: 'ticket', ref: 'PROJ-456', role: null }],
        blocks: [],
        comments: [],
      }).success,
    ).toBe(true);
  });

  it('reuses the status PR facts and summary schemas in task.get prFacts', () => {
    const output = browserOperations['task.get'].output;
    const entry = output.shape.prFacts.unwrap().element;
    expect(entry.shape.facts.unwrap()).toBe(prFactsSchema);
    // task.get leaves out the status-only state; every other summary field is the status one.
    expect(entry.shape.summary.unwrap().shape).toStrictEqual(
      prSummarySchema.omit({ state: true }).shape,
    );
    const base = {
      task: { key: 'PROJ-123', project: 'web', column: 'dev', membership: 'active' },
      turn: null,
      links: [{ kind: 'pr', ref: 'acme/web#43', role: null }],
      blocks: [],
      comments: [],
    };
    expect(
      output.safeParse({
        ...base,
        prFacts: [{ repo: 'acme/web', number: 43, facts: null, summary: null }],
      }).success,
    ).toBe(true);
    expect(
      output.safeParse({ ...base, prFacts: [{ number: 43, facts: null, summary: null }] }).success,
    ).toBe(false);
  });

  it('shows handed links and the return on task.get and inbox.get turns', () => {
    const op = (id: string) => {
      const operation = OPERATIONS.find((entry) => entry.id === id);
      if (operation === undefined) throw new Error(`Missing ${id}`);
      return operation;
    };
    const at = '2026-01-05T09:30:00.000Z';
    const handed = {
      repo: 'acme/web',
      number: 42,
      kind: 'review',
      id: 'PRR_1',
      postedAt: at,
      url: 'https://github.com/acme/web/pull/42#pullrequestreview-1',
      editedAt: at,
      comments: [
        { id: 'PRRC_1', url: 'https://github.com/acme/web/pull/42#discussion_r1', threadId: 'T_1' },
      ],
    };
    const returned = {
      by: 'agent:rev/rev-1',
      from: 'review',
      turn: 'T2',
      block: 'B5',
      reason: 'Handle the empty list.',
    };
    const turn = { id: 'T3', column: 'dev', addressee: 'worker', at, taken: null, closed: null };
    const task = { key: 'PROJ-123', project: 'web', column: 'dev', membership: 'active' };
    const taskGet = (value: unknown) =>
      op('task.get').output.safeParse({ task, turn: value, links: [], blocks: [], comments: [] });
    expect(taskGet({ ...turn, handed: [handed], returned }).success).toBe(true);
    expect(taskGet({ ...turn, handed: [] }).success).toBe(true);
    expect(taskGet(turn).success).toBe(false);
    expect(taskGet({ ...turn, handed: [], returned: { ...returned, block: 'T2' } }).success).toBe(
      false,
    );
    const inboxTurn = {
      id: 'T3',
      task: 'PROJ-123',
      column: 'dev',
      addressee: 'worker',
      reason: 'Changes were requested.',
      handed: [handed],
      returned,
      head: null,
      at,
      taken: null,
    };
    const inbox = (value: unknown) =>
      op('inbox.get').output.safeParse({ comments: [], blocks: [], turns: [value] });
    expect(inbox(inboxTurn).success).toBe(true);
    expect(inbox({ ...inboxTurn, handed: [{ ...handed, url: 'file:///etc' }] }).success).toBe(
      false,
    );
  });

  it('takes a review report with whole counts and a one-line note of up to 200 characters', () => {
    const report = OPERATIONS.find((entry) => entry.id === 'review.report');
    if (report === undefined) throw new Error('Missing review.report');
    const input = {
      turn: 'T9',
      sha: 'a'.repeat(40),
      verdict: 'approve',
      reviewId: 'PRR_kwDO-A_1=',
      p1: 0,
      p2: 0,
      p3: 2,
      note: 'n'.repeat(200),
    };
    expect(report.input.safeParse(input).success).toBe(true);
    for (const bad of [
      { p1: 0.5 },
      { p2: -1 },
      { p3: undefined },
      { note: 'n'.repeat(201) },
      { note: 'two\nlines' },
      { note: 'line\r' },
      { note: '  ' },
      { note: '' },
      { reviewId: 'x'.repeat(129) },
      { reviewId: 'a b' },
      { sha: 'abc1234' },
      { verdict: 'comment' },
      { key: 'k' },
    ]) {
      const parsed = report.input.safeParse({ ...input, ...bad });
      expect(parsed.success, JSON.stringify(bad)).toBe(false);
      if (parsed.error !== undefined) expect(errorCodeOf(parsed.error)).toBe('usage');
    }
    const wrongKind = report.input.safeParse({ ...input, turn: 'B9' });
    expect(wrongKind.error === undefined ? null : errorCodeOf(wrongKind.error)).toBe(
      'wrong_id_kind',
    );
  });

  it('lists the rounds of a reviews task in task.get, each with every field', () => {
    const get = OPERATIONS.find((entry) => entry.id === 'task.get');
    if (get === undefined) throw new Error('Missing task.get');
    const task = { key: 'acme/web#42', project: 'web', column: 'done', membership: 'active' };
    const at = '2026-01-05T09:30:00.000Z';
    const report = {
      verdict: 'skipped',
      sha: 'a'.repeat(40),
      p1: 0,
      p2: 0,
      p3: 0,
      note: null,
      reviewId: null,
      url: null,
      late: false,
      at,
    };
    const round = {
      number: 1,
      turn: 'T9',
      head: 'a'.repeat(40),
      startedBy: 'request',
      startedAt: at,
      endedAt: at,
      outcome: 'submitted',
      report,
    };
    const parse = (rounds?: unknown) =>
      get.output.safeParse({
        task: { ...task, flow: 'reviews', doneReason: 'skipped' },
        turn: null,
        ...(rounds === undefined ? {} : { rounds }),
        links: [],
        blocks: [],
        comments: [],
      }).success;
    expect(parse()).toBe(true);
    expect(parse([])).toBe(true);
    const open = { startedBy: null, endedAt: null, outcome: null, report: null, head: null };
    expect(parse([round, { ...round, number: 2, ...open }])).toBe(true);
    for (const field of Object.keys(round))
      expect(parse([{ ...round, [field]: undefined }]), field).toBe(false);
    for (const field of Object.keys(report))
      expect(parse([{ ...round, report: { ...report, [field]: undefined } }]), field).toBe(false);
  });

  it("lists the operator's own reviews of a reviews task in task.get, each with every field", () => {
    const get = OPERATIONS.find((entry) => entry.id === 'task.get');
    if (get === undefined) throw new Error('Missing task.get');
    const at = '2026-01-05T09:30:00.000Z';
    const own = {
      state: 'approved',
      head: 'a'.repeat(40),
      at,
      url: 'https://github.com/acme/web/pull/42#pullrequestreview-1',
    };
    const parse = (ownReviews?: unknown) =>
      get.output.safeParse({
        task: {
          key: 'acme/web#42',
          project: 'web',
          column: 'author',
          membership: 'active',
          flow: 'reviews',
        },
        turn: null,
        rounds: [],
        ...(ownReviews === undefined ? {} : { ownReviews }),
        links: [],
        blocks: [],
        comments: [],
      }).success;
    expect(parse()).toBe(true);
    expect(parse([])).toBe(true);
    for (const state of ['approved', 'changes_requested', 'dismissed'])
      expect(parse([own, { ...own, state }]), state).toBe(true);
    expect(parse([{ ...own, url: null }])).toBe(true);
    expect(parse([{ ...own, state: 'commented' }])).toBe(false);
    for (const extra of [{ kind: 'own_review' }, { number: 2 }, { report: null }, { p1: 0 }])
      expect(parse([{ ...own, ...extra }]), JSON.stringify(extra)).toBe(false);
    for (const field of Object.keys(own))
      expect(parse([{ ...own, [field]: undefined }]), field).toBe(false);
  });

  it('takes a round with and without its unreported review and boardOnly', () => {
    const at = '2026-01-05T09:30:00.000Z';
    const sha = 'a'.repeat(40);
    const report = {
      verdict: 'approve',
      sha,
      p1: 0,
      p2: 0,
      p3: 0,
      note: null,
      reviewId: '7',
      url: null,
      late: false,
      at,
    };
    const round = {
      number: 1,
      turn: 'T1',
      head: sha,
      startedBy: 'request',
      startedAt: at,
      endedAt: null,
      outcome: null,
      report,
    };
    const parse = (value: object) =>
      browserOperations['task.get'].output.shape.rounds.safeParse([value]).success;
    const unreported = { state: 'approved', head: sha, at, url: null };
    expect(parse(round)).toBe(true);
    expect(parse({ ...round, report: { ...report, boardOnly: true }, unreported })).toBe(true);
    expect(parse({ ...round, report: { ...report, postedAt: at } })).toBe(true);
    expect(parse({ ...round, report: { ...report, postedAt: null } })).toBe(false);
    expect(parse({ ...round, unreported: null })).toBe(false);
    const missing = browserOperations['task.get'].output.shape.missingRounds;
    expect(missing.safeParse([1, 3]).success).toBe(true);
    expect(missing.safeParse(undefined).success).toBe(true);
    expect(missing.safeParse([0]).success).toBe(false);
    expect(parse({ ...round, unreported: { ...unreported, state: 'commented' } })).toBe(false);
  });

  it('takes an inbox entry with and without its flow and stalled review', () => {
    const entry = {
      id: 'I1',
      project: 'web',
      kind: 'board_observation',
      severity: 'attention',
      text: 'Stalled',
      at: '2026-01-05T09:30:00.000Z',
      task: 'acme/web#42',
    };
    const parse = (extra: object) => inboxEntrySchema.safeParse({ ...entry, ...extra }).success;
    expect(parse({})).toBe(true);
    for (const stalledReview of ['wait', 'unreported', 'missing', 'cancel'])
      expect(parse({ flow: 'reviews', stalledReview }), stalledReview).toBe(true);
    expect(parse({ stalledReview: 'review-wait' })).toBe(false);
  });

  it('takes a status.get row with and without review, each field of it required', () => {
    const at = '2026-01-05T09:30:00.000Z';
    const row = {
      key: 'acme/web#42',
      project: 'web',
      column: 'author',
      columnEnteredAt: at,
      membership: 'active',
      flow: 'reviews',
      state: 'ticket not observed',
      prCount: 1,
      sessionCount: 0,
      openBlocks: 0,
      blocks: [],
      turn: null,
      prSummary: null,
      links: { ticket: null, prs: [], sessions: [] },
    };
    const verdict = {
      state: 'changes_requested',
      by: 'agent',
      findings: { p1: 1, p2: 1, p3: 0 },
      boardOnly: false,
    };
    const review = {
      owner: 'agent',
      enteredAt: at,
      round: 2,
      due: 're_request',
      waitsSince: at,
      headMoved: true,
      verdict,
    };
    const parse = (value?: unknown) =>
      statusTaskSchema.safeParse({ ...row, ...(value === undefined ? {} : { review: value }) })
        .success;
    expect(parse()).toBe(true);
    expect(parse(review)).toBe(true);
    expect(parse({ ...review, round: null, due: null, waitsSince: null, verdict: null })).toBe(
      true,
    );
    expect(
      parse({
        ...review,
        verdict: { ...verdict, state: 'dismissed', by: 'operator', findings: null },
      }),
    ).toBe(true);
    expect(parse({ ...review, verdict: { ...verdict, state: 'commented' } })).toBe(false);
    // The fields an older daemon does not send.
    const known = { requestedAt: at, reviewer: 'octocat', roundRefusals: ['draft', 'shadow'] };
    expect(parse({ ...review, ...known })).toBe(true);
    expect(parse({ ...review, requestedAt: null, reviewer: null, roundRefusals: [] })).toBe(true);
    expect(parse({ ...review, roundRefusals: ['running'] })).toBe(false);
    for (const field of Object.keys(review))
      expect(parse({ ...review, [field]: undefined }), field).toBe(false);
    for (const field of Object.keys(verdict))
      expect(parse({ ...review, verdict: { ...verdict, [field]: undefined } }), field).toBe(false);
  });

  it('projects operation grants and mode grants by role', () => {
    const byId = new Map(OPERATIONS.map((operation) => [operation.id, operation]));
    const schema = byId.get('schema.get');
    const tokenList = byId.get('token.list');
    const unblock = byId.get('block.unblock');
    if (schema === undefined || tokenList === undefined || unblock === undefined)
      throw new Error('Missing catalog operation');

    expect(roleCanUseOperation(schema, 'worker')).toBe(true);
    expect(roleCanUseOperation(tokenList, 'worker')).toBe(false);
    expect(roleCanUseOperation(tokenList, 'operator')).toBe(true);
    expect(roleCanUseOperation(unblock, 'orchestrator', 'reason')).toBe(true);
    expect(roleCanUseOperation(unblock, 'orchestrator', 'done')).toBe(false);
    expect(roleCanUseOperation(unblock, 'worker', 'done')).toBe(true);
    expect(roleCanUseOperation(unblock, 'worker', 'withdraw')).toBe(true);
  });

  it('maps every grant to the roles that may hold it', () => {
    // Pins ROLE_GRANTS in src/ops/roles.ts; changing a row is a Changed checks entry.
    const GRANT_HOLDERS: Record<Grant, readonly SchemaRole[]> = {
      operator: ['operator'],
      'project-agent': ['worker', 'orchestrator'],
      'task-worker': ['worker'],
      'column-orchestrator': ['orchestrator'],
      'task-curator': ['orchestrator'],
      'block-addressee': ['operator', 'worker', 'orchestrator'],
      'block-author': ['operator', 'worker', 'orchestrator'],
      // A caller with an integration token; no board role holds it.
      integration: [],
    };

    for (const grant of GRANTS) {
      const holders = SCHEMA_ROLES.filter((role) =>
        roleCanUseOperation({ grants: [{ grant }] }, role),
      );
      expect(holders, grant).toEqual(GRANT_HOLDERS[grant]);
      if (grant !== 'integration') expect(holders.length, grant).toBeGreaterThan(0);
    }
    expect(Object.keys(GRANT_HOLDERS).sort()).toEqual([...GRANTS].sort());
  });

  it('has unique ids, CLI commands and MCP names', () => {
    for (const pick of [
      (op: (typeof OPERATIONS)[number]) => op.id,
      (op: (typeof OPERATIONS)[number]) => op.cli.command,
      (op: (typeof OPERATIONS)[number]) => op.mcp.name,
    ]) {
      const values = OPERATIONS.map(pick);
      expect(new Set(values).size).toBe(values.length);
    }
    for (const op of OPERATIONS) {
      expect(op.mcp.name).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
      expect(op.cli.command).toMatch(/\S/);
    }
  });

  it.each(OPERATIONS.map((op) => [op.id, op] as const))(
    '%s binds the idempotency key exactly when it is a mutation',
    (_id, op) => {
      const mutation = op.kind === 'mutation';
      expect(op.cli.key).toBe(mutation ? '--key' : null);
      expect(op.mcp.key).toBe(mutation ? 'idempotencyKey' : null);
    },
  );

  it('marks only the mutations that write new rows as non-destructive', () => {
    const additive = ['block.ask', 'project.ask', 'comment.add', 'block.create', 'block.followup'];
    const mutations = OPERATIONS.filter((op) => op.kind === 'mutation');
    expect(mutations.filter((op) => !op.mcp.destructive).map((op) => op.id)).toEqual(additive);
    for (const op of mutations) {
      if (additive.includes(op.id)) continue;
      expect(op.mcp.destructive, op.id).toBe(true);
    }
    for (const op of OPERATIONS.filter((entry) => entry.kind === 'query')) {
      expect(op.mcp.destructive, op.id).toBe(false);
    }
  });

  it('never puts the idempotency key into an input schema', () => {
    for (const { input } of schemas) {
      for (const branch of inputBranches(input)) {
        expect(propertyNames(branch)).not.toContain('key');
        expect(propertyNames(branch)).not.toContain('idempotencyKey');
      }
    }
  });

  it('provides use and neighboring-tool guidance for every MCP tool', () => {
    for (const op of OPERATIONS) {
      expect(op.mcp.whenToUse.trim(), op.id).not.toBe('');
      expect(op.mcp.whenNotToUse.trim(), op.id).not.toBe('');
      expect(op.mcp.whenNotToUse, op.id).toMatch(/Use [a-z]+_[a-z]+/);
    }
  });

  it('describes every property and closes every object in inputs and outputs', () => {
    for (const { op, input, output } of schemas) {
      for (const [side, json] of [
        ['input', input],
        ['output', output],
      ] as const) {
        const walked = walk(json);
        expect(walked.undescribed, `${op.id} ${side}`).toEqual([]);
        expect(walked.open, `${op.id} ${side}`).toEqual([]);
      }
    }
  });

  it('bounds every string and array in every input', () => {
    const unbounded: string[] = [];
    const visit = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((child, index) => {
          visit(child, `${path}[${String(index)}]`);
        });
        return;
      }
      if (!isObject(node)) return;
      const types = [node['type']].flat();
      const fixed = 'enum' in node || 'const' in node;
      if (types.includes('string') && !fixed && typeof node['maxLength'] !== 'number') {
        unbounded.push(`${path} string`);
      }
      if (types.includes('array') && typeof node['maxItems'] !== 'number') {
        unbounded.push(`${path} array`);
      }
      for (const [key, child] of Object.entries(node)) visit(child, `${path}.${key}`);
    };
    for (const { op, input } of schemas) visit(input, op.id);
    expect(unbounded).toEqual([]);
  });

  it('refuses an over-long comment and too many inbox acks with usage', () => {
    const add = OPERATIONS.find((op) => op.id === 'comment.add');
    const comment = (text: string) => add?.input.safeParse({ task: 'PROJ-123', text });
    expect(comment('x'.repeat(20_000))?.success).toBe(true);
    const long = comment('x'.repeat(20_001));
    expect(long?.success).toBe(false);
    if (long?.error !== undefined) expect(errorCodeOf(long.error)).toBe('usage');

    const ack = OPERATIONS.find((op) => op.id === 'inbox.ack');
    const entries = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: `C${String(index + 1)}`, revision: 1 }));
    expect(ack?.input.safeParse({ entries: entries(100) }).success).toBe(true);
    const many = ack?.input.safeParse({ entries: entries(101) });
    expect(many?.success).toBe(false);
    if (many?.error !== undefined) expect(errorCodeOf(many.error)).toBe('usage');
  });

  it('lets token.revoke take any name the pre-#242 enrollment could store', () => {
    const revoke = OPERATIONS.find((op) => op.id === 'token.revoke');
    expect(revoke?.input.safeParse({ name: 'x'.repeat(257) }).success).toBe(true);
    expect(revoke?.input.safeParse({ name: 'old desk' }).success).toBe(true);
    const revokeJson = schemas.find(({ op }) => op.id === 'token.revoke')?.input;
    const nameJson = isObject(revokeJson?.['properties']) ? revokeJson['properties']['name'] : {};
    expect(isObject(nameJson) && nameJson['maxLength']).toBe(1_048_576);
  });

  it('caps task keys at 300 characters in inputs only', () => {
    const key300 = `P${'A'.repeat(297)}-1`;
    const key301 = `P${'A'.repeat(298)}-1`;
    expect(key300).toHaveLength(300);
    const get = OPERATIONS.find((op) => op.id === 'task.get');
    const link = OPERATIONS.find((op) => op.id === 'link.add');
    expect(get?.input.safeParse({ task: key300 }).success).toBe(true);
    const long = get?.input.safeParse({ task: key301 });
    expect(long?.success).toBe(false);
    if (long?.error !== undefined) expect(errorCodeOf(long.error)).toBe('usage');

    const getOutput = get?.examples[0]?.output as { task: { key: string } } | undefined;
    const linkOutput = link?.examples[0]?.output as { task: string } | undefined;
    if (getOutput === undefined || linkOutput === undefined) throw new Error('no examples');
    expect(
      get?.output.safeParse({ ...getOutput, task: { ...getOutput.task, key: key301 } }).error,
    ).toBeUndefined();
    expect(link?.output.safeParse({ ...linkOutput, task: key301 }).error).toBeUndefined();
    const linkJson = schemas.find(({ op }) => op.id === 'link.add')?.output;
    const taskJson = isObject(linkJson?.['properties']) ? linkJson['properties']['task'] : {};
    expect(isObject(taskJson) && 'maxLength' in taskJson).toBe(false);
  });

  it('has opaque payloads only at the two named schema.get fields', () => {
    const opaque = schemas.flatMap(({ op, input, output }) => [
      ...walk(input).opaque.map((path) => `${op.id} input${path}`),
      ...walk(output).opaque.map((path) => `${op.id} output${path}`),
    ]);
    expect(opaque).toEqual([
      'schema.get output.operations[].inputSchema',
      'schema.get output.operations[].outputSchema',
    ]);
  });

  it.each(OPERATIONS.map((op) => [op.id, op] as const))('%s examples parse', (_id, op) => {
    expect(op.examples.length).toBeGreaterThan(0);
    for (const example of op.examples) {
      expect(op.input.safeParse(example.input).error).toBeUndefined();
      expect(op.output.safeParse(example.output).error).toBeUndefined();
    }
  });

  it('lists only server errors that exist in the error catalog', () => {
    for (const op of OPERATIONS) {
      for (const code of op.errors) {
        expect(ERRORS[code].status, `${op.id} ${code}`).not.toBeNull();
      }
    }
  });

  it('binds every op to CLI and MCP, and Slack only on the exceptions list', () => {
    const slackExceptions = {
      'status.get': { kind: 'slash-command', usage: '/board status' },
      'task.get': { kind: 'slash-command', usage: '/board task <KEY> [why]' },
      'task.history': { kind: 'slash-command', usage: '/board task <KEY> history' },
      'token.list': { kind: 'slash-command', usage: '/board tokens' },
      'item.retry': { kind: 'button', label: 'Retry' },
      'item.close': { kind: 'button', label: 'Close' },
      'block.answer': { kind: 'thread-reply' },
      'block.followup': { kind: 'thread-reply' },
    };
    const slack = Object.fromEntries(
      OPERATIONS.filter((op) => op.slack !== null).map((op) => [op.id, op.slack]),
    );
    expect(slack).toEqual(slackExceptions);
    expect(
      OPERATIONS.filter((op) => op.slack?.kind === 'slash-command').map((op) => op.id),
    ).toEqual(['status.get', 'task.get', 'task.history', 'token.list']);
    for (const op of OPERATIONS) {
      expect(op.cli.command).not.toBe('');
      expect(op.mcp.name).toBe(op.id.replace('.', '_'));
    }
  });

  it('names an input property with every CLI arg, in every union branch', () => {
    for (const { op, input } of schemas) {
      for (const branch of inputBranches(input)) {
        for (const arg of op.cli.args) expect(propertyNames(branch), op.id).toContain(arg);
      }
    }
  });

  it('binds one CLI flag per branch of a union input, and none to a plain input', () => {
    for (const { op, input } of schemas) {
      const branches = inputBranches(input);
      if (input['oneOf'] === undefined) {
        expect(op.cli.modes, op.id).toBeNull();
        continue;
      }
      const modes = op.cli.modes ?? [];
      expect(modes.map((m) => m.mode).sort(), op.id).toEqual(
        branches.map((branch) => branchMode(branch)).sort(),
      );
      expect(new Set(modes.map((m) => m.flag)).size, op.id).toBe(modes.length);
      for (const { mode, flag, value } of modes) {
        expect(flag, op.id).not.toBe(op.cli.key);
        const branch = branches.find((b) => branchMode(b) === mode);
        if (branch === undefined || value === null) continue;
        expect(propertyNames(branch), `${op.id} ${flag}`).toContain(value);
        expect(['mode', ...op.cli.args], `${op.id} ${flag}`).not.toContain(value);
      }
    }
  });

  it('binds a CLI view to a boolean input field and a free flag', () => {
    const flagOf = (field: string) =>
      `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    for (const { op, input } of schemas) {
      const view = op.cli.view;
      if (view === undefined) continue;
      const branches = inputBranches(input);
      for (const branch of branches) {
        const properties = branch['properties'] as Record<string, JsonObject> | undefined;
        expect(properties?.[view.when]?.['type'], `${op.id} ${view.when}`).toBe('boolean');
      }
      const taken = [
        ...branches.flatMap((branch) => propertyNames(branch).map(flagOf)),
        ...(op.cli.modes ?? []).map((mode) => mode.flag),
        '--key',
        '--json',
      ];
      expect(taken, op.id).not.toContain(view.hide.flag);
    }
    const task = OPERATIONS.find((op) => op.id === 'task.get');
    expect(task?.cli.view).toEqual({
      when: 'why',
      lead: { label: 'waits for', path: ['why', 'waitsFor', 'text'] },
      hide: {
        path: ['why', 'gates'],
        field: 'enabled',
        flag: '--all',
        description:
          'With --why on a terminal, also list the gates of disabled columns; JSON always lists every column.',
      },
    });
    const viewed = (view: NonNullable<NonNullable<typeof task>['cli']['view']>) =>
      defineOperation({
        id: 'test.view',
        kind: 'query',
        description: 'Throwaway.',
        input: z.strictObject({
          name: z.string().describe('Name.'),
          why: z.boolean().optional().describe('Why.'),
        }),
        output: z.strictObject({}),
        grants: 'any',
        errors: [],
        cli: { command: 'test', args: [], view },
        mcp: { whenToUse: 'Test.', whenNotToUse: 'Use another_test instead.' },
        slack: null,
        examples: [{ summary: 'x', input: { name: 'x' }, output: {} }],
      });
    const view = {
      when: 'why',
      lead: { label: 'x', path: ['x'] },
      hide: { path: ['y'], field: 'enabled', flag: '--all', description: 'All.' },
    } as const;
    expect(viewed(view).cli.view).toEqual(view);
    expect(() => viewed({ ...view, when: 'name' })).toThrow(/boolean input field name/);
    expect(() => viewed({ ...view, when: 'missing' })).toThrow(/boolean input field missing/);
    for (const flag of ['--name', '--why', '--key', '--json'] as const)
      expect(() => viewed({ ...view, hide: { ...view.hide, flag } })).toThrow(/already taken/);
  });

  it('binds a CLI notice to an optional true output field', () => {
    for (const { op, output } of schemas) {
      const notice = op.cli.notice;
      if (notice === undefined) continue;
      const properties = output['properties'] as Record<string, JsonObject> | undefined;
      expect(properties?.[notice.when]?.['const'], `${op.id} ${notice.when}`).toBe(true);
      expect(output['required'] ?? [], `${op.id} ${notice.when}`).not.toContain(notice.when);
    }
    const add = OPERATIONS.find((op) => op.id === 'task.add');
    expect(add?.cli.notice).toEqual({
      when: 'otherSpelling',
      label: 'task already on the board as',
      path: ['task', 'key'],
    });
  });

  it('binds unblock as --done [ref] | --reason <reason> | --withdraw <answer>', () => {
    const unblock = OPERATIONS.find((op) => op.id === 'block.unblock');
    expect(unblock?.cli).toEqual({
      command: 'unblock',
      args: ['block'],
      modes: [
        { mode: 'done', flag: '--done', value: 'ref' },
        { mode: 'reason', flag: '--reason', value: 'reason' },
        { mode: 'withdraw', flag: '--withdraw', value: 'answer' },
      ],
      key: '--key',
    });
    expect(unblock?.input.safeParse({ mode: 'done', block: 'B13' }).success).toBe(true);
    expect(unblock?.input.safeParse({ mode: 'withdraw', block: 'B12' }).success).toBe(false);
    expect(
      unblock?.input.safeParse({ mode: 'withdraw', block: 'B12', answer: 'Answered elsewhere.' })
        .success,
    ).toBe(true);
  });

  it('task.order binds --before/--after <anchor> | --top | --bottom', () => {
    const order = OPERATIONS.find((op) => op.id === 'task.order');
    if (order === undefined) throw new Error('Missing task.order');
    expect(order.cli).toEqual({
      command: 'order',
      args: ['task'],
      modes: [
        { mode: 'before', flag: '--before', value: 'anchor' },
        { mode: 'after', flag: '--after', value: 'anchor' },
        { mode: 'top', flag: '--top', value: null },
        { mode: 'bottom', flag: '--bottom', value: null },
      ],
      key: '--key',
    });
    expect(order.cli.defaultMode).toBeUndefined();
    expect(order.explicitKeyModes).toEqual(['before', 'after', 'top', 'bottom']);
    expect(order.input.safeParse({ mode: 'before', task: 'A-1', anchor: 'A-2' }).success).toBe(
      true,
    );
    expect(order.input.safeParse({ mode: 'after', task: 'A-1' }).success).toBe(false);
    expect(order.input.safeParse({ mode: 'top', task: 'A-1', anchor: 'A-2' }).success).toBe(false);
    expect(order.input.safeParse({ mode: 'bottom', task: 'A-1' }).success).toBe(true);
  });

  it('requires an exact revision when acknowledging a comment', () => {
    const ack = OPERATIONS.find((op) => op.id === 'inbox.ack');
    expect(ack?.input.safeParse({ entries: [{ id: 'C3', revision: 2 }] }).success).toBe(true);
    expect(ack?.input.safeParse({ entries: [{ id: 'C3' }] }).success).toBe(false);
    expect(ack?.input.safeParse({ ids: ['C3'] }).success).toBe(false);
  });

  it('takes the ring id of a doorbell and reports already handled entries', () => {
    const ack = OPERATIONS.find((op) => op.id === 'inbox.ack');
    for (const id of ['N18-1', 'N18']) {
      expect(ack?.input.safeParse({ entries: [{ id }] }).success, id).toBe(true);
    }
    for (const id of ['N0-1', 'N18-0', '(N18-1)', 'N18-1@1', 'N1234567890123456-1']) {
      const result = ack?.input.safeParse({ entries: [{ id }] });
      expect(result?.success, id).toBe(false);
      if (result?.error !== undefined) expect(errorCodeOf(result.error), id).toBe('usage');
    }
    expect(ack?.input.safeParse({ entries: [{ id: 'N18-1', revision: 1 }] }).success).toBe(false);
    expect(ack?.output.safeParse({ acked: ['N18-1'], alreadyHandled: ['N18-1'] }).success).toBe(
      true,
    );
    expect(ack?.output.safeParse({ acked: ['B13'] }).success).toBe(true);
  });

  it('gives wrong_id_kind for a task key passed as a block ID', () => {
    const answer = OPERATIONS.find((op) => op.id === 'block.answer');
    const result = answer?.input.safeParse({ block: 'PROJ-123', text: 'Yes.' });
    expect(result?.success).toBe(false);
    if (result?.error === undefined) return;
    expect(errorCodeOf(result.error)).toBe('wrong_id_kind');
  });
});

describe('grants', () => {
  const operator = { grant: 'operator' };
  const projectAgent = { grant: 'project-agent' };
  const integration = { grant: 'integration' };
  const id = ['wrong_id_kind', 'not_found'] as const;
  const archived = [...id, 'task_archived'] as const;
  // id, kind, grants, preconditions, specific errors
  const table: [string, string, unknown, unknown, readonly ServerErrorCode[]][] = [
    ['status.get', 'query', [operator, projectAgent, integration], null, ['not_found']],
    [
      'task.get',
      'query',
      [operator, projectAgent, integration],
      null,
      [...id, 'github_unavailable'],
    ],
    ['task.history', 'query', [operator, projectAgent, integration], null, id],
    ['schema.get', 'query', 'any', null, []],
    ['inbox.get', 'query', [projectAgent, operator], null, ['not_found']],
    ['inbox.operator', 'query', [operator], null, []],
    [
      'inbox.ack',
      'mutation',
      [projectAgent, operator],
      null,
      [...id, 'stale_comment_revision', 'takeover_required'],
    ],
    ['token.list', 'query', [operator], null, []],
    ['token.revoke', 'mutation', [operator], null, ['not_found']],
    ['task.add', 'mutation', [operator], null, id],
    ['task.archive', 'mutation', [operator], null, archived],
    [
      'link.add',
      'mutation',
      [operator],
      null,
      [...archived, 'link_conflict', 'github_unavailable'],
    ],
    ['link.remove', 'mutation', [operator], null, [...archived, 'link_conflict']],
    ['item.retry', 'mutation', [operator], null, [...archived, 'retry_not_applicable']],
    ['item.close', 'mutation', [operator], null, id],
    ['block.ask', 'mutation', [projectAgent], null, archived],
    ['project.ask', 'mutation', [projectAgent], null, ['not_found']],
    ['comment.add', 'mutation', [projectAgent, operator], null, archived],
    ['comment.edit', 'mutation', [projectAgent, operator], null, archived],
    ['block.create', 'mutation', [{ grant: 'column-orchestrator' }, operator], null, archived],
    [
      'block.hold',
      'mutation',
      [
        { grant: 'task-worker', flows: ['dev'] },
        { grant: 'column-orchestrator' },
        { grant: 'task-curator' },
        operator,
      ],
      null,
      [
        ...archived,
        'ticket_not_watchable',
        'tracker_unavailable',
        'pr_not_watchable',
        'pr_unavailable',
      ],
    ],
    [
      'block.escalate',
      'mutation',
      [{ grant: 'block-addressee' }],
      { blockTypes: ['code', 'needs_input', 'dependency', 'external'] },
      ['wrong_id_kind', 'not_found', 'block_not_open', 'wrong_block_type', 'task_archived'],
    ],
    [
      'block.answer',
      'mutation',
      [{ grant: 'block-addressee' }, operator],
      { blockTypes: ['needs_input'] },
      ['wrong_id_kind', 'not_found', 'block_not_open', 'wrong_block_type', 'task_archived'],
    ],
    [
      'block.followup',
      'mutation',
      [operator],
      null,
      ['wrong_id_kind', 'not_found', 'block_still_open', 'task_archived'],
    ],
    ['block.get', 'query', [operator], null, id],
    [
      'block.unblock',
      'mutation',
      [
        { grant: 'task-worker', mode: 'done', blockTypes: ['code'] },
        { grant: 'block-addressee', mode: 'reason' },
        { grant: 'column-orchestrator', mode: 'reason', blockTypes: ['code'] },
        { grant: 'operator', mode: 'reason' },
        { grant: 'block-author', mode: 'withdraw', blockTypes: ['needs_input'] },
        { grant: 'block-author', mode: 'reason', blockTypes: ['hold'] },
        { grant: 'task-curator', mode: 'reason', blockTypes: ['hold'] },
      ],
      null,
      ['wrong_id_kind', 'not_found', 'block_not_open', 'wrong_block_type', 'task_archived'],
    ],
    [
      'task.submit',
      'mutation',
      [{ grant: 'task-worker' }, { grant: 'column-orchestrator' }, operator],
      null,
      [
        ...archived,
        'turn_closed',
        'not_turn_taker',
        'submit_sha_required',
        'submit_basis_invalid',
        'submit_source_not_tested',
        'head_mismatch',
        'github_unavailable',
      ],
    ],
    [
      'task.return',
      'mutation',
      [{ grant: 'task-worker' }, { grant: 'column-orchestrator' }, operator],
      null,
      [...archived, 'turn_closed', 'not_turn_taker', 'return_not_allowed'],
    ],
    [
      'task.wait',
      'mutation',
      [{ grant: 'task-worker' }, { grant: 'column-orchestrator' }, operator],
      null,
      [
        ...archived,
        'not_operator',
        'turn_closed',
        'not_turn_taker',
        'turn_wait_limit',
        'no_active_wait',
      ],
    ],
    [
      'review.report',
      'mutation',
      [{ grant: 'column-orchestrator' }],
      null,
      [...id, 'not_turn_taker', 'report_invalid'],
    ],
    ['review.take', 'mutation', [operator], null, [...archived, 'review_not_allowed']],
    ['review.round', 'mutation', [operator], null, [...archived, 'review_not_allowed']],
    [
      'review.cancelled',
      'mutation',
      [{ grant: 'column-orchestrator' }],
      null,
      [...id, 'review_not_allowed'],
    ],
    [
      'task.move',
      'mutation',
      [operator],
      null,
      [
        ...archived,
        'move_not_allowed',
        'move_outside_todo_group',
        'work_started',
        'column_mirrored',
      ],
    ],
    [
      'task.order',
      'mutation',
      [operator],
      null,
      [...archived, 'order_anchor_invalid', 'order_not_allowed'],
    ],
    ['config.get', 'query', [operator, projectAgent], null, ['not_found']],
    ['columns.describe', 'query', [operator, projectAgent], null, ['not_found']],
  ];

  it('declares the eight grants', () => {
    expect(GRANTS).toEqual([
      'operator',
      'project-agent',
      'task-worker',
      'column-orchestrator',
      'task-curator',
      'block-addressee',
      'block-author',
      'integration',
    ]);
  });

  it('pins the 37 operations with kinds, grants, preconditions and errors', () => {
    const order = Object.keys(ERRORS);
    expect(
      OPERATIONS.map((op) => [op.id, op.kind, op.grants, op.preconditions, op.errors]),
    ).toEqual(
      table.map(([opId, kind, grants, preconditions, specific]) => {
        const common: ServerErrorCode[] = [
          'usage',
          'forbidden',
          'identity_unavailable',
          'starting',
          'stopping',
          'not_implemented',
        ];
        if (kind === 'mutation') common.push('idempotency_key_mismatch');
        const errors = [...new Set([...common, ...specific])].sort(
          (a, b) => order.indexOf(a) - order.indexOf(b),
        );
        return [opId, kind, grants, preconditions, errors];
      }),
    );
    expect(OPERATIONS).toHaveLength(37);
  });

  it('names a branch of the input discriminator in every grant mode', () => {
    for (const { op, input } of schemas) {
      if (op.grants === 'any') continue;
      const modes = inputBranches(input).flatMap((branch) => branchMode(branch) ?? []);
      for (const rule of op.grants) {
        if (rule.mode !== undefined) expect(modes, op.id).toContain(rule.mode);
      }
    }
  });

  it('lists wrong_block_type where preconditions exist, and on block.unblock for a wrong mode', () => {
    const withPreconditions = OPERATIONS.filter((op) => op.preconditions !== null).map(
      (op) => op.id,
    );
    const withWrongType = OPERATIONS.filter((op) => op.errors.includes('wrong_block_type')).map(
      (op) => op.id,
    );
    expect(withPreconditions).toEqual(['block.escalate', 'block.answer']);
    expect(withWrongType).toEqual(['block.escalate', 'block.answer', 'block.unblock']);
  });

  it('lists task_archived on task mutations only', () => {
    const missing = OPERATIONS.filter(
      (op) => op.kind === 'mutation' && !op.errors.includes('task_archived'),
    ).map((op) => op.id);
    // review.report stores a report on an archived task too, and review.cancelled confirms there.
    expect(missing).toEqual([
      'inbox.ack',
      'token.revoke',
      'task.add',
      'item.close',
      'project.ask',
      'review.report',
      'review.cancelled',
    ]);
  });
});

describe('comment shape', () => {
  const comment: JsonObject = { ...z.toJSONSchema(commentSchema, { io: 'output' }) };
  delete comment['$schema'];

  it('includes task, block link, revision and trust marker on every comment', () => {
    const properties = isObject(comment['properties']) ? comment['properties'] : {};
    expect(Object.keys(properties)).toEqual([
      'id',
      'task',
      'block',
      'author',
      'at',
      'text',
      'revision',
      'ackedRevision',
      'unreadBy',
      'untrusted',
    ]);
    expect(comment['required']).toEqual(
      Object.keys(properties).filter((key) => key !== 'unreadBy'),
    );
    expect(properties['untrusted']).toMatchObject({ const: true });
  });

  it('is the comment shape in every output that returns comments', () => {
    const output = (opId: string): JsonObject => {
      const found = schemas.find(({ op }) => op.id === opId);
      const properties = found?.output['properties'];
      return isObject(properties) ? properties : {};
    };
    const itemsOf = (node: unknown) => (isObject(node) ? node['items'] : undefined);
    expect(itemsOf(output('task.get')['comments'])).toEqual(comment);
    expect(itemsOf(output('inbox.get')['comments'])).toEqual(comment);
    expect(output('comment.add')['comment']).toEqual(comment);
    expect(output('comment.edit')['comment']).toEqual(comment);
    expect(output('block.answer')['comment']).toEqual(comment);
    expect(output('block.followup')['comment']).toEqual(comment);
  });

  it('gives every at and *At output property the date-time format', () => {
    const timestamps = schemas.flatMap(({ op, output }) =>
      walk(output)
        .properties.filter(({ name }) => name === 'at' || name.endsWith('At'))
        .map(({ path, node }) => ({ path: `${op.id}${path}`, node })),
    );
    expect(timestamps.length).toBeGreaterThan(0);
    for (const { path, node } of timestamps) {
      const nullable =
        [
          'unblockedAt',
          'completedAt',
          'lastActivityAt',
          'endedAt',
          'factAt',
          'observedAt',
          'lastCompleteAt',
          'approvedAt',
          'lastUsedAt',
          'lastDispatchAt',
          'lastGoodAt',
          'columnEnteredAt',
          'readAt',
          'requestedAt',
        ].some((name) => path.endsWith(name)) &&
        !path.includes('.prSummary') &&
        !path.includes('.prFacts[].summary');
      expect(Array.isArray(node['anyOf']), path).toBe(nullable);
      const variants: unknown[] = Array.isArray(node['anyOf']) ? node['anyOf'] : [node];
      expect(
        variants.map((variant) =>
          isObject(variant) ? [variant['type'], variant['format']] : [undefined, undefined],
        ),
        path,
      ).toEqual(
        nullable
          ? [
              ['string', 'date-time'],
              ['null', undefined],
            ]
          : [['string', 'date-time']],
      );
    }
  });
});

describe('snapshot', () => {
  it('pins the catalog excluding columns.describe after scoping project operators', async () => {
    const baseline = catalogSnapshotBody(
      OPERATIONS.filter((operation) => operation.id !== 'columns.describe'),
    );
    // Manual moves extend task.move, move views, schema metadata and the error catalog. #761
    // then added sources[].project, sources[].waitsForBudget (the runner's rate limit pause)
    // and board-wide project, sources and services texts to status.get; the external_round kind
    // extends the task.history event kinds. #733 adds the review-rule gate reasons and condition
    // to task.get --why. The web Turn section then set web on inbox.ack, task.submit and
    // task.return; their schemas, grants and errors are unchanged. #738 adds the mirror move kind
    // and reason, sources[].failure and the github-project service texts. #755 adds
    // tasks[].qaSubmission to status.get. #753 adds the optional approvals list to status.get
    // prSummary and task.get PR links. #737 adds task.order, tasks[].position, the
    // order_anchor_invalid code and the task_reordered kind; the task.order description
    // names its one-placement and non-blank key rule. #798 drops the other-project operator
    // source from status.get bindings and rewords the inbox.operator description. #800 names the
    // operator's take of a turn addressed to it in inbox.ack and points it to inbox_operator, the
    // operator kind of unbound columns in config.get and the no-turn Done without a live worker.
    // #804 adds task.wait, the optional turn wait in turn views, the turn_wait_limit code and the
    // turn wait event kinds. #810 adds the optional projects[].columns[].quietAfterMs to
    // config.get. #815 says which items item.close also closes the block of. #826 rewords the
    // task.wait guidance and its reason field. #827 lets the operator end a turn's wait early:
    // task.wait gains end and web, optional for, reason and output wait, the ended outcome, and
    // the not_operator and no_active_wait codes. #841 rewords the task.wait description, its
    // guidance and its reason field: wait only on what the Board cannot see, not on what it watches,
    // unless your own next step needs the watched fact, and names mergeability. #771 adds the
    // optional noSession fields to inbox.operator entries and a no-session item to its example.
    // #799 adds state and since to status.get unlinkedSessions, and leaves lifecycle, health,
    // healthSince and rateLimitResetAt out of ended and absent ones, keeping a terminal lifecycle
    // in detail and counting a listed errored one as ended. #858 rewords the inbox.ack
    // description, guidance and block example: the operator acks a block addressed to it that
    // rang its session. #802 adds the optional pr to move views. #811 adds block.get, the
    // operator's read of one block with its replies and project. #891 adds the
    // awaiting_required_reviewers gate reason, task.get why.waiting[].reviewers and status.get
    // tasks[].awaitedReviewers. #900 lets task.submit omit sha outside Dev on a task with no
    // linked PR: optional sha, nullable output sha, the submit_sha_required code, the optional
    // task_submitted sha and task.get why.submittedWithoutCommit; the basis and from fields, the
    // submit_basis_invalid hint and the task.submit guidance say to omit basis and from there.
    // #903 rewords the status.get services[].lastGoodAt description for a gateway. #911 rewords
    // the identity_missing hint: a Spur session or spur send first, the Slack token route only
    // with Slack. #910 adds task.get why.waitsFor (optional for older daemons, its kind naming
    // archived), the optional gates[].waitsFor and the cli.view binding, and rewords the task.get
    // guidance, why and gates descriptions. #926 describes the default-branch lookback and
    // confirmation time in status.get, including push suites before their first check run.
    // #952 adds the optional projects[].flows to config.get (absent from an older daemon).
    // #968 adds the optional note of task.get why.gates[].conditions[] for ignoreChecks, and
    // says status.get sources[].defaultBranch is null for a repo with watchDefaultBranch false.
    // #954 adds the optional PR facts requestEvents and ownReviews and rewords the flows
    // description in config.get.
    // #955 adds the optional PR fact foundBy and rewords the operatorGithubLogin, flows and teams
    // descriptions in config.get.
    // #956 adds the reviews columns to the task, why and status column ids.
    // #957 adds the order_not_allowed code to task.order and widens task.get why and task.move
    // move views to the reviews columns and move reasons.
    // #983 adds the approval_dismissed move reason to the task.get why and task.move move views.
    // #958 adds the takeover_required code to inbox.ack and names it in its guidance, the
    // orchestrator:agent-review addressee, the agent-review turn, submission and inbox columns,
    // the optional task flow and doneReason, the no_verdict and merged_before_review move
    // reasons, flows.reviews.orchestrator and agent-review on board-wide spurProjects columns.
    // #959 adds review.report, the report_invalid code, the optional rounds of task.get, the
    // review_reported kind and the skipped move and done reason, and rewords the not_turn_taker
    // hint.
    // #981 adds link_conflict to link.remove, rewords its message and adds task.get why.alsoOn.
    // #960 adds the optional ownReviews of task.get, the operator's own verdicts.
    // #961 adds review.take, review.round and review.cancelled, the review_not_allowed code, the
    // cancelled turn outcome, three event kinds, the optional task reviewOwner and cancelling, the
    // optional inbox.get cancellations and rounds[].report.text, and rewords the inbox.get and
    // review.report guidance, the review_due and no_verdict move reasons and the flows texts.
    // #964 adds the optional review of a detailed status.get row of a reviews task.
    // #965 sets web on review.take and review.round and adds the optional requestedAt, reviewer and
    // roundRefusals of that review, rounds[].report.boardOnly, rounds[].report.postedAt and
    // rounds[].unreported and missingRounds of task.get, the optional task reviewPr, and flow and
    // stalledReview of inbox.operator entries.
    // #997 rewords rounds[].report.postedAt of task.get: a review GitHub shows on any commit.
    // #1020 adds the required bindings.curators of status.get and rewords the inbox.operator
    // description: _board entries also reach an operator every board project lists.
    // #1040 adds the reviews space to status.get transport[].spaces.
    // #1044 adds the optional times of task.history events, the exact values behind the summary,
    // absent from an older daemon.
    // #1065 adds the optional stopReason of session facts in status.get and task.get, present
    // only for a stopped session.
    // #1076 adds the update_source_too_old error code.
    // #1064 adds block.hold, the hold block type, the on_hold task hold, the task-curator grant,
    // the optional hold of task.get why and status.get tasks, the hold unblock grants and the
    // block.escalate preconditions, rewords the holds, openBlocks and blocks descriptions, and
    // adds the grant rule flows that keep the block.hold worker grant to dev tasks, named in the
    // grant rule description, and names in block.hold the stall questions it stops.
    // #1066 adds the optional watch input and output of block.hold, its watch example and
    // whenToUse text, and the ticket_not_watchable and tracker_unavailable error codes.
    // #1085 adds the pr-comment watch input and output of block.hold, its example and whenToUse
    // text, and the pr_not_watchable and pr_unavailable error codes.
    // #1088 adds the optional unreadBy of a comment, filled by task.get, and names in inbox.ack
    // which comments the operator token acks.
    // #1092 rewords the prSummary checks descriptions of status.get: a skipped required check
    // passes, and skipped checks are left out when none is required.
    // #1096 adds wrong_block_type to block.unblock and says in its whenToUse text which mode fits
    // which block type.
    // #1101 adds the optional includePrFacts input and prFacts output of task.get, its example
    // and whenToUse text.
    // #1102 adds the integration grant to status.get, task.get and task.history, the
    // integration:<token name> actor ID and the optional kind, projects and validUntil of
    // token.list, and rewords the token.list and token.revoke texts for both token kinds.
    // #1110 adds the optional session source of status.get sessions, unlinkedSessions and
    // links.sessions, of task.get links and sessions, absent from an older daemon, and says that
    // status.get sources[].project is null for every session source, and that the warmingUp,
    // spurUnavailable and services texts of status.get cover the extra session sources. The
    // source is absent for a Spur session. The optional source of the columns.describe session
    // view is outside this pin.
    // #1104 adds the rate_limited error code of the integration listener.
    // #1147 adds the optional projects[].operatorGithubLogin output of config.get, absent from an
    // older daemon, its example value, and names PR author logins in its description.
    // #1159 adds the optional otherSpelling output and the CLI notice of task.add and rewords its
    // description.
    // #1167 adds the optional projects[].columns[].notify output of config.get, the column notice
    // recipient, null without notify and absent from an older daemon, its example values, and
    // names notice recipients in its description. The columns.describe notify is outside this pin.
    // #1169 adds the optional submission and qaSubmission pendingUntil output of status.get,
    // present only while the submit is pending and absent from an older daemon, and describes when
    // a still-pending submit is overdue. It also adds the optional prSummary state output of
    // status.get, present only for a merged or closed pull request while the row's latest submit
    // is pending and absent from an older daemon. task.get and the integration outputs leave both
    // out.
    expect(await catalogVersion(baseline)).toBe(
      'b61a5066453779b5bf523711edfbb4aecdcb4fc4d50c3cbb3c3676978f08c1e3',
    );
  });
  const throwaway = (input: z.ZodObject, output: z.ZodType) =>
    defineOperation({
      id: 'test.op',
      kind: 'query',
      description: 'Throwaway.',
      input,
      output,
      grants: 'any',
      errors: [],
      cli: { command: 'test', args: [] },
      mcp: { whenToUse: 'Test.', whenNotToUse: 'Use another_test instead.' },
      slack: null,
      examples: [{ summary: 'x', input: {}, output: {} }],
    });
  const plain = z.strictObject({ a: z.string().describe('A.') });
  const transformed = z.strictObject({
    a: z
      .string()
      .transform((s) => s.length)
      .describe('A.'),
  });

  it('throws for a transform on an input field and on an output field', () => {
    expect(() => catalogSnapshotBody([throwaway(plain, plain)])).not.toThrow();
    expect(() => catalogSnapshotBody([throwaway(transformed, plain)])).toThrow(/Transforms/);
    expect(() => catalogSnapshotBody([throwaway(plain, transformed)])).toThrow(/Transforms/);
  });

  it('matches the committed ops.snapshot.json, with version as its hash', async () => {
    const body = catalogSnapshotBody(OPERATIONS);
    const committed: unknown = JSON.parse(
      readFileSync(new URL('../ops.snapshot.json', import.meta.url), 'utf8'),
    );
    const stale = 'ops.snapshot.json is stale: run pnpm gen:ops-snapshot';
    const expected = {
      version: await catalogVersion(body),
      ...body,
    };
    expect(await buildCatalogSnapshot(OPERATIONS)).toEqual(expected);
    expect(committed, stale).toEqual(expected);
  });

  it('hashes key-sorted JSON, so key order does not change the version', async () => {
    expect(await catalogVersion({ a: 1, b: [{ c: 2, d: 3 }] })).toBe(
      await catalogVersion({ b: [{ d: 3, c: 2 }], a: 1 }),
    );
    expect(await catalogVersion('')).toMatch(/^[0-9a-f]{64}$/);
  });
});
