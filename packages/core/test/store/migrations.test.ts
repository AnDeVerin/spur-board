import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { messageRefSchema } from '@spur-board/contracts';
import { configSchema, prSourceId, type PrFacts } from '@spur-board/contracts';
import { Kysely, SqliteDialect, type CompiledQuery } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { advanceConversationCursor } from '../../src/app/conversations.ts';
import { reconcileTaskPrs } from '../../src/app/pr-associations.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import type { Tables } from '../../src/index.ts';
import {
  KEEP_BACKUPS,
  migrate,
  migrationsDir,
  pruneBackups,
  readMigrations,
  type Migration,
} from '../../src/store/migrate.ts';
import { openStore } from '../../src/store/store.ts';
import { rawDatabase } from '../support/store.ts';
import { SLACK_ON } from '../support/config.ts';
import { insertSampleRows, sampleRows, tableNames } from './sample-rows.ts';

const INDEXES: Record<string, { table: string; columns: string[]; partialUnique: boolean }> = {
  review_report_turn: {
    table: 'review_report',
    columns: ['turn_id', 'id'],
    partialUnique: false,
  },
  review_report_accepted: { table: 'review_report', columns: ['turn_id'], partialUnique: true },
  source_cost_source_at: { table: 'source_cost', columns: ['source', 'at'], partialUnique: false },
  task_stable_tracker_id: {
    table: 'task',
    columns: ['project', 'tracker_kind', 'tracker_id'],
    partialUnique: true,
  },
  link_pr_pair: { table: 'link', columns: ['task_id', 'repo', 'number'], partialUnique: true },
  link_session_pair: { table: 'link', columns: ['task_id', 'session_id'], partialUnique: true },
  link_ticket_pair: { table: 'link', columns: ['task_id', 'ticket_key'], partialUnique: true },
  link_one_active_pr: { table: 'link', columns: ['task_id'], partialUnique: true },
  submission_task_column_submitted: {
    table: 'submission',
    columns: ['task_id', 'column', 'submitted_at'],
    partialUnique: false,
  },
  block_task_state: { table: 'block', columns: ['task_id', 'state'], partialUnique: false },
  comment_task_id: { table: 'comment', columns: ['task_id', 'id'], partialUnique: false },
  comment_conversation_message: {
    table: 'comment',
    columns: ['conversation_ref', 'message_ref'],
    partialUnique: false,
  },
  event_task_id: { table: 'event', columns: ['task_id', 'id'], partialUnique: false },
  event_at: { table: 'event', columns: ['at'], partialUnique: false },
  outbox_state_next_at: { table: 'outbox', columns: ['state', 'next_at'], partialUnique: false },
  outbox_parent_outbox_id: {
    table: 'outbox',
    columns: ['parent_outbox_id'],
    partialUnique: false,
  },
  notification_due: {
    table: 'notification',
    columns: ['acked_at', 'next_at'],
    partialUnique: false,
  },
  notification_block: {
    table: 'notification',
    columns: ['block_id', 'id'],
    partialUnique: false,
  },
  notification_turn: {
    table: 'notification',
    columns: ['turn_id', 'id'],
    partialUnique: false,
  },
  turn_one_unclosed: { table: 'turn', columns: ['task_id'], partialUnique: true },
  operator_item_active: {
    table: 'operator_item',
    columns: ['item_key', 'cleared_at'],
    partialUnique: false,
  },
  pr_ticket_key_lookup: {
    table: 'pr_ticket_key',
    columns: ['ticket_key', 'source'],
    partialUnique: false,
  },
  operator_token_status_expiry: {
    table: 'operator_token',
    columns: ['status', 'expires_at'],
    partialUnique: false,
  },
  integration_token_status_expiry: {
    table: 'integration_token',
    columns: ['status', 'expires_at'],
    partialUnique: false,
  },
};

const real = readMigrations(migrationsDir);
// The synthetic migrations follow the real chain, so their versions move with it.
const latest = real.length;
const MIRROR_COLUMNS = ['failure_code', 'failure_message', 'project_title'];
const EMPTY_MIRROR = { failure_code: null, failure_message: null, project_title: null };
const prefix = (version: number): string => String(version).padStart(4, '0');
const probe: Migration = {
  version: latest + 1,
  name: `${prefix(latest + 1)}_probe`,
  sql: 'ALTER TABLE task ADD COLUMN probe TEXT; CREATE TABLE probe (id INTEGER PRIMARY KEY) STRICT;',
};
const failing: Migration = {
  version: latest + 2,
  name: `${prefix(latest + 2)}_failing`,
  sql: 'CREATE TABLE half (x INTEGER) STRICT; INSERT INTO no_such_table VALUES (1);',
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'core-migrate-'));
}

/** A raw connection with the store PRAGMAs, plus a Kysely view of it. Closed after the test. */
function rawDb(file: string): { raw: Database.Database; db: Kysely<Tables> } {
  const raw = rawDatabase(file);
  const db = new Kysely<Tables>({ dialect: new SqliteDialect({ database: raw }) });
  cleanup.push(() => db.destroy());
  return { raw, db };
}

function userVersion(raw: Database.Database): number {
  return raw.pragma('user_version', { simple: true }) as number;
}

function tables(raw: Database.Database): string[] {
  return raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
    .pluck()
    .all() as string[];
}

function rows(raw: Database.Database, table: string): unknown[] {
  return raw.prepare(`SELECT * FROM "${table}"`).all();
}

function expectSampleRows(raw: Database.Database, extra: Record<string, object> = {}): void {
  for (const table of tableNames) {
    expect(rows(raw, table)).toEqual([{ ...sampleRows[table], ...extra[table] }]);
  }
}

/** Inserts `row` with raw SQL, for rows in the shape of an older schema. */
function insertRaw(raw: Database.Database, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  raw
    .prepare(
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    )
    .run(...Object.values(row));
}

/** Task columns added after 0028, left out of every old-shape `sampleRows.task` insert. */
const POST_0028_TASK = ['position', 'flow', 'review_owner', 'round_queued'];
const POST_0029_TURN = [
  'wait_reason',
  'wait_since',
  'wait_until',
  'wait_ended_at',
  'wait_count',
  'waited_ms',
  'started_by',
  'cancel_confirmed_at',
];

/** `row` without the columns a later migration added. */
function without(row: object, columns: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([name]) => !columns.includes(name)));
}

function backups(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.bak'));
}

/** Migration backups of `board.db`, exactly as `migrate` names them. */
function boardBackups(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^board\.db\.v\d+\.\d{8}T\d{9}Z\.bak$/.test(name))
    .sort();
}

/** `count` synthetic migrations after the real chain, each adding one table. */
function steps(count: number): Migration[] {
  return Array.from({ length: count }, (_, i) => ({
    version: latest + 1 + i,
    name: `${prefix(latest + 1 + i)}_step_${String(i)}`,
    sql: `CREATE TABLE step_${String(i)} (id INTEGER PRIMARY KEY) STRICT;`,
  }));
}

function mode(file: string): number {
  return statSync(file).mode & 0o777;
}

function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('migrate', () => {
  it('creates every table and index from an empty file', () => {
    const dir = tempDir();
    const store = openStore(join(dir, 'board.db'));
    cleanup.push(() => store.close());
    const raw = new Database(join(dir, 'board.db'), { readonly: true });
    cleanup.push(() => raw.close());

    expect(tables(raw).sort()).toEqual([...tableNames].sort());
    const indexes = raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT GLOB 'sqlite_autoindex_*'",
      )
      .pluck()
      .all() as string[];
    expect(indexes.sort()).toEqual(Object.keys(INDEXES).sort());
    for (const [name, spec] of Object.entries(INDEXES)) {
      const columns = raw.prepare('SELECT name FROM pragma_index_info(?)').pluck().all(name);
      expect(columns, name).toEqual(spec.columns);
      const listed = raw
        .prepare('SELECT "unique", partial FROM pragma_index_list(?) WHERE name = ?')
        .all(spec.table, name);
      const flag = spec.partialUnique ? 1 : 0;
      expect(listed, name).toEqual([{ unique: flag, partial: flag }]);
    }
    // A table rebuild of task drops these; the rebuild must recreate them (0029).
    const triggers = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .pluck()
      .all();
    expect(triggers).toEqual(['task_position_insert', 'task_position_update']);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
    expect(userVersion(raw)).toBe(latest);
    expect(store.migration).toEqual({
      from: 0,
      to: latest,
      applied: real.map((migration) => migration.name),
      backup: null,
    });
    expect(backups(dir)).toEqual([]);
  });

  it('looks up comments by conversation and message through comment_conversation_message', async () => {
    const { raw, db } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real);
    const queries: CompiledQuery[] = [];
    const logged = new Kysely<Tables>({
      dialect: new SqliteDialect({ database: raw }),
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    cleanup.push(() => logged.destroy());

    await advanceConversationCursor(
      logged,
      { ...sampleRows.conversation },
      messageRefSchema.parse('m3'),
      '2026-01-02T03:04:05.000Z',
    );
    const cursor = queries.find((q) => q.sql.startsWith('select') && q.sql.includes('"comment"'));
    const linked = db
      .selectFrom('comment')
      .selectAll()
      .where('conversation_ref', '=', 'c')
      .where('message_ref', '=', 'm')
      .compile();

    expect(cursor).toBeDefined();
    for (const query of [cursor, linked]) {
      if (query === undefined) continue;
      const plan = raw
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.parameters);
      expect(
        plan.map((step) => step.detail),
        query.sql,
      ).toEqual([
        'SEARCH comment USING INDEX comment_conversation_message (conversation_ref=? AND message_ref=?)',
      ]);
    }
  });

  it('looks up retained PRs by task key through pr_ticket_key', async () => {
    const { raw, db } = rawDb(join(tempDir(), 'board.db'));
    const migration = migrate(raw, real);
    const config = configSchema.parse({
      projects: [
        {
          id: 'proj',
          tracker: { type: 'github-issues', repo: 'x/y', label: 'board' },
          repos: ['x/y'],
          operatorGithubLogin: 'operator',
        },
      ],
      operator: { slack: 'operator' },
      slack: SLACK_ON,
      digest: { tz: 'UTC' },
    });
    const source = prSourceId('proj', 'x/y');
    const facts = (number: number, ticketKeys: string[]): PrFacts => ({
      repo: 'x/y',
      number,
      url: `https://github.com/x/y/pull/${String(number)}`,
      title: 'work',
      author: 'worker',
      headSha: 'a'.repeat(40),
      headBranch: 'feature',
      state: 'merged',
      draft: false,
      mergeable: 'unknown',
      mergeState: 'unknown',
      requiredChecks: [],
      checks: [],
      reviews: [],
      reviewThreads: [],
      reviewRequests: [],
      ticketKeys,
      updatedAt: sampleRows.task.created_at,
    });
    const taskId = 1;
    await db
      .insertInto('task')
      .values({ ...sampleRows.task, id: taskId })
      .execute();
    for (const [number, key] of [
      [7, sampleRows.task.key],
      [8, 'o/r#999'],
    ] as const) {
      await db
        .insertInto('pr_snapshot')
        .values({
          ...sampleRows.pr_snapshot,
          number,
          state: 'merged',
          detail: JSON.stringify(facts(number, [key])),
          source,
        })
        .execute();
      await db
        .insertInto('pr_ticket_key')
        .values({ repo: 'x/y', number, source, ticket_key: key })
        .execute();
    }
    const queries: CompiledQuery[] = [];
    const logged = new Kysely<Tables>({
      dialect: new SqliteDialect({ database: raw }),
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    cleanup.push(() => logged.destroy());

    await scanTransaction(
      {
        db: logged,
        migration,
        transaction: (fn) => logged.transaction().execute(fn),
        close: () => logged.destroy(),
      },
      config,
      (trx) => reconcileTaskPrs(trx, config, taskId, sampleRows.task.created_at),
      { now: () => Date.parse(sampleRows.task.created_at) },
    );

    expect(queries.map((q) => q.sql)).not.toContain('select * from "pr_snapshot"');
    const lookup = queries.find((q) => q.sql.includes('"pr_ticket_key"'));
    expect(lookup).toBeDefined();
    const plan = raw
      .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${lookup?.sql ?? ''}`)
      .all(...(lookup?.parameters ?? []))
      .map((step) => step.detail);
    expect(
      plan.filter((step) => step.startsWith('SCAN')),
      plan.join('\n'),
    ).toEqual([]);
    expect(plan).toContainEqual(
      expect.stringMatching(
        /^SEARCH .*USING (COVERING )?INDEX pr_ticket_key_lookup \(ticket_key=\? AND source=\?\)/,
      ),
    );
    expect(plan).toContainEqual(
      expect.stringMatching(
        /^SEARCH .*USING INDEX sqlite_autoindex_pr_snapshot_1 \(repo=\? AND number=\?\)/,
      ),
    );
    expect(await db.selectFrom('link').select(['task_id', 'repo', 'number']).execute()).toEqual([
      { task_id: taskId, repo: 'x/y', number: 7 },
    ]);
  });

  it('backfills pr_ticket_key from snapshot and per-source polling keys', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 21));
    const snapshot = (repo: string, number: number, source: string, detail: string) => {
      insertRaw(raw, 'pr_snapshot', {
        ...without(sampleRows.pr_snapshot, ['merged_seen_at']),
        repo,
        number,
        source,
        detail,
      });
    };
    snapshot('O/R', 7, 'github:web:o/r', '{"ticketKeys":["WEBDEV-1","WEBDEV-1"]}');
    snapshot('o/r', 9, 'github:board:o/r', '{"ticketKeys":[1,"o/r#9"]}');
    snapshot('o/r', 8, 'github:board:o/r', 'not json');
    const polling = JSON.stringify({
      state: 'merged',
      headSha: 'a'.repeat(40),
      recheckAt: null,
      ticketKeys: ['o/r#9'],
    });
    insertRaw(raw, 'meta', { key: 'pr-poll:github:board:o/r:pr:o/r#7', value: polling });
    insertRaw(raw, 'meta', { key: 'pr-poll:github:board:o/r:pr:o/r#8', value: 'garbage' });
    snapshot('My-Org/a_b.c-d', 12, 'github:web:my-org/a_b.c-d', '{}');
    const keys = (ticketKeys: string[]) => JSON.stringify({ ticketKeys });
    for (const [key, ticketKey] of [
      ['pr-poll:github:a:b:my-org/a_b.c-d:pr:my-org/a_b.c-d#12', 'K-1'],
      ['pr-poll:github:x:o/r:pr:o/r#09', 'leading-zero'],
      ['pr-poll:github:x:o/r:xx:o/r#9', 'no-pr-segment'],
      ['pr-poll::pr:o/r#9', 'empty-source'],
      ['pr-poll:github:x:o/r:pr:o/r#', 'no-number'],
      ['pr-poll:github:x:o/r:pr:o/r9', 'no-hash'],
    ] as const) {
      insertRaw(raw, 'meta', { key, value: keys([ticketKey]) });
    }

    migrate(raw, real);

    expect(
      raw.prepare('SELECT * FROM pr_ticket_key ORDER BY repo, number, source, ticket_key').all(),
    ).toEqual([
      {
        repo: 'My-Org/a_b.c-d',
        number: 12,
        source: 'github:a:b:my-org/a_b.c-d',
        ticket_key: 'K-1',
      },
      { repo: 'O/R', number: 7, source: 'github:board:o/r', ticket_key: 'o/r#9' },
      { repo: 'O/R', number: 7, source: 'github:web:o/r', ticket_key: 'WEBDEV-1' },
      { repo: 'o/r', number: 9, source: 'github:board:o/r', ticket_key: 'o/r#9' },
    ]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE name = 'pr_snapshot_lower_identity'").all(),
    ).toEqual([]);
  });

  it('joins parsed polling keys to pr_snapshot through an index in the pr_ticket_key backfill', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 21));
    const sql = real[21]?.sql ?? '';
    const start = sql.indexOf('CREATE INDEX pr_snapshot_lower_identity');
    const end = sql.indexOf('DROP INDEX pr_snapshot_lower_identity');
    const [createIndex = '', backfill = ''] = sql.slice(start, end).split(';');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    raw.exec(sql.slice(0, sql.indexOf('INSERT OR IGNORE')));
    raw.exec(`${createIndex};`);

    const plan = raw
      .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${backfill}`)
      .all()
      .map((step) => step.detail);

    expect(plan).toContainEqual(
      expect.stringMatching(
        /^SEARCH s USING INDEX pr_snapshot_lower_identity \(<expr>=\? AND number=\?\)/,
      ),
    );
    expect(plan.filter((step) => /^SCAN (s|pr_snapshot)\b/.test(step))).toEqual([]);
  });

  it('adds an empty budget to source rows written before 0023', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 22));
    const budget = ['budget_remaining', 'budget_limit', 'budget_reset_at'];
    // 0025 and 0028 add default_branch and the mirror columns later, so the row written at
    // 0022 has none of them.
    const row = without(sampleRows.source_state, [...budget, 'default_branch', ...MIRROR_COLUMNS]);
    insertRaw(raw, 'source_state', row);

    migrate(raw, real);

    expect(rows(raw, 'source_state')).toEqual([
      {
        ...row,
        budget_remaining: null,
        budget_limit: null,
        budget_reset_at: null,
        default_branch: null,
        ...EMPTY_MIRROR,
      },
    ]);
  });

  it('leaves via empty on event rows written before 0024', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 23));
    insertRaw(raw, 'task', without(sampleRows.task, POST_0028_TASK));
    const row = without(sampleRows.event, ['via']);
    insertRaw(raw, 'event', row);

    migrate(raw, real);

    expect(rows(raw, 'event')).toEqual([{ ...row, via: null }]);
  });

  it('leaves default_branch empty on source rows written before 0025', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 24));
    const row = without(sampleRows.source_state, ['default_branch', ...MIRROR_COLUMNS]);
    insertRaw(raw, 'source_state', row);

    migrate(raw, real);

    expect(rows(raw, 'source_state')).toEqual([{ ...row, default_branch: null, ...EMPTY_MIRROR }]);
  });

  it('leaves the mirror columns empty on source rows written before 0028', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 27));
    const row = without(sampleRows.source_state, MIRROR_COLUMNS);
    insertRaw(raw, 'source_state', row);

    migrate(raw, real);

    expect(rows(raw, 'source_state')).toEqual([{ ...row, ...EMPTY_MIRROR }]);
  });

  it('orders live tasks by column entry time from a 0028 database', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 28));
    const task = (
      id: number,
      project: string,
      column: string,
      created_at: string,
      membership = 'active',
    ) => {
      insertRaw(raw, 'task', {
        ...without(sampleRows.task, POST_0028_TASK),
        id,
        project,
        key: `o/r#${String(id)}`,
        tracker_id: String(id),
        membership,
        column,
        shadow_column: null,
        created_at,
      });
    };
    let eventId = 0;
    const event = (taskId: number, kind: string, at: string, payload: object) => {
      eventId += 1;
      insertRaw(raw, 'event', {
        ...without(sampleRows.event, ['via']),
        id: eventId,
        task_id: taskId,
        kind,
        at,
        payload: JSON.stringify(payload),
      });
    };
    // Created without milliseconds, no entry event: by time it precedes 2, by text it does not.
    task(1, 'proj', 'todo', '2026-01-01T10:00:00Z');
    task(2, 'proj', 'todo', '2026-01-01T09:00:00.000Z');
    event(2, 'task_moved', '2026-01-01T10:00:00.500Z', { from: 'triage', to: 'todo' });
    task(3, 'proj', 'todo', '2026-01-01T10:00:01.000Z');
    task(4, 'proj', 'todo', '2026-01-01T09:00:00.000Z');
    // Equal entry times: journal order puts 4 (event 2) before 3 (event 3).
    event(4, 'task_manually_moved', '2026-01-01T10:00:01.000Z', {
      from: 'dev',
      to: 'todo',
      reason: 'x',
    });
    event(3, 'task_added', '2026-01-01T10:00:01.000Z', { column: 'todo' });
    task(5, 'proj', 'todo', '2026-01-01T09:00:00.000Z');
    event(5, 'task_corrected', '2026-01-01T10:00:02.000Z', {
      from: 'dev',
      to: 'todo',
      reason: 'x',
      shadow: false,
    });
    // Shadow-only entries never count, though they are later in the journal and earlier in time.
    event(5, 'task_corrected', '2026-01-01T08:00:00.000Z', {
      from: 'dev',
      to: 'todo',
      reason: 'x',
      shadow: true,
    });
    task(6, 'proj', 'todo', '2026-01-01T10:00:03.000Z');
    event(6, 'task_mirror_moved', '2026-01-01T08:00:00.000Z', {
      from: 'triage',
      to: 'todo',
      source: 's',
      shadow: true,
    });
    task(7, 'proj', 'todo', '2026-01-01T07:00:00.000Z', 'archived');
    task(8, 'other', 'todo', '2026-01-01T11:00:00.000Z');
    task(9, 'proj', 'ready-for-dev', '2026-01-01T12:00:00.000Z');
    task(10, 'proj', 'ready-for-dev', '2026-01-01T12:00:00.000Z');

    migrate(raw, real);

    expect(raw.prepare('SELECT id, position FROM task ORDER BY id').all()).toEqual([
      { id: 1, position: 1 },
      { id: 2, position: 2 },
      { id: 3, position: 4 },
      { id: 4, position: 3 },
      { id: 5, position: 5 },
      { id: 6, position: 6 },
      { id: 7, position: 0 },
      { id: 8, position: 1 },
      { id: 9, position: 1 },
      { id: 10, position: 2 },
    ]);
  });

  it('preserves submissions and stored results from 0025 with nullable provenance and valid foreign keys', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 25));
    insertRaw(raw, 'task', without(sampleRows.task, POST_0028_TASK));
    const submission = without(sampleRows.submission, [
      'basis',
      'source_sha',
      'basis_reason',
      'tested_source_id',
      'stale_head_sha',
    ]);
    insertRaw(raw, 'submission', submission);
    insertRaw(raw, 'command', sampleRows.command);
    migrate(raw, real);
    expect(rows(raw, 'submission')).toEqual([
      {
        ...submission,
        basis: null,
        source_sha: null,
        basis_reason: null,
        tested_source_id: null,
        stale_head_sha: null,
      },
    ]);
    expect(rows(raw, 'command')).toEqual([sampleRows.command]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps rows written at N-1 when migrating to N', async () => {
    const dir = tempDir();
    const { raw, db } = rawDb(join(dir, 'board.db'));
    migrate(raw, real);
    await insertSampleRows(db);

    const result = migrate(raw, [...real, probe]);

    expect(result.applied).toEqual([probe.name]);
    expect(result).toMatchObject({ from: latest, to: probe.version });
    expect(userVersion(raw)).toBe(probe.version);
    expectSampleRows(raw, { task: { probe: null } });
    expect(tables(raw)).toContain('probe');
    expect(result.backup).not.toBeNull();
    expect(backups(dir)).toHaveLength(1);
    const backup = new Database(result.backup ?? '', { readonly: true });
    cleanup.push(() => backup.close());
    expect(userVersion(backup)).toBe(latest);
    expectSampleRows(backup);
    expect(readdirSync(dir).some((name) => name.endsWith('.partial'))).toBe(false);
  });

  it('rolls back every pending migration when one throws and keeps the backup', async () => {
    const dir = tempDir();
    const { raw, db } = rawDb(join(dir, 'board.db'));
    migrate(raw, real);
    await insertSampleRows(db);

    expect(() => migrate(raw, [...real, probe, failing])).toThrow(
      new RegExp(`${failing.name}.*v${String(latest)}`),
    );

    expect(userVersion(raw)).toBe(latest);
    expect(tables(raw)).not.toContain('probe');
    expect(tables(raw)).not.toContain('half');
    expectSampleRows(raw);
    expect(backups(dir)).toHaveLength(1);
    expect(raw.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('applies nothing and writes no backup on a current database', async () => {
    const dir = tempDir();
    const file = join(dir, 'board.db');
    const first = openStore(file);
    await insertSampleRows(first.db);
    await first.close();
    const before = readdirSync(dir).sort();

    const second = openStore(file);
    expect(second.migration).toEqual({ from: latest, to: latest, applied: [], backup: null });
    for (const table of tableNames) {
      expect(await second.db.selectFrom(table).selectAll().execute()).toEqual([sampleRows[table]]);
    }
    await second.close();

    expect(readdirSync(dir).sort()).toEqual(before);
    expect(backups(dir)).toEqual([]);
  });

  it('keeps v1 outbox and comment rows with empty delivery columns', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    const delivery = real.findIndex((migration) => migration.name === '0002_delivery');
    migrate(raw, real.slice(0, delivery));
    const comment = without(sampleRows.comment, ['delivery_state']);
    const outbox = without(sampleRows.outbox, [
      'parent_outbox_id',
      'first_attempt_at',
      'first_delivery_at',
      'attempt_started',
      'space',
    ]);
    insertRaw(
      raw,
      'task',
      without(sampleRows.task, [
        'manual_include',
        'manual_exclude',
        'last_change_at',
        'terminal_at',
        'archive_slot_at',
        'reopened_at',
        ...POST_0028_TASK,
      ]),
    );
    insertRaw(raw, 'block', without(sampleRows.block, ['project', 'addressee_spur_project']));
    insertRaw(raw, 'comment', comment);
    insertRaw(raw, 'outbox', outbox);

    migrate(raw, real);

    expect(rows(raw, 'comment')).toEqual([{ ...comment, delivery_state: null }]);
    expect(rows(raw, 'outbox')).toEqual([
      {
        ...outbox,
        parent_outbox_id: null,
        first_attempt_at: null,
        first_delivery_at: null,
        attempt_started: 0,
        space: null,
      },
    ]);
    expect(rows(raw, 'conversation')).toEqual([]);
    expect(rows(raw, 'transport_health')).toEqual([]);
    expect(rows(raw, 'space_slot')).toEqual([]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps uncertain v2 rows without a delivery-search bound', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    const search = real.findIndex((migration) => migration.name === '0003_delivery_search');
    migrate(raw, real.slice(0, search));
    const outbox = {
      ...without(sampleRows.outbox, ['first_delivery_at', 'attempt_started', 'space']),
      uncertain: 1,
    };
    insertRaw(raw, 'outbox', outbox);

    migrate(raw, real);

    expect(rows(raw, 'outbox')).toEqual([
      { ...outbox, first_delivery_at: null, attempt_started: 0, space: null },
    ]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('marks legacy in-flight rows as started and leaves other rows unstarted', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    const started = real.findIndex((migration) => migration.name === '0004_attempt_started');
    migrate(raw, real.slice(0, started));
    const legacy = without(sampleRows.outbox, ['attempt_started', 'space']);
    insertRaw(raw, 'outbox', { ...legacy, id: 1, dedupe_key: 'pending' });
    insertRaw(raw, 'outbox', {
      ...legacy,
      id: 2,
      dedupe_key: 'in-flight',
      state: 'in_flight',
      attempts: 1,
    });

    migrate(raw, real);

    expect(raw.prepare('SELECT id, attempt_started FROM outbox ORDER BY id').all()).toEqual([
      { id: 1, attempt_started: 0 },
      { id: 2, attempt_started: 1 },
    ]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps task and link identities when upgrading an existing observation-free store', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 4));
    insertRaw(
      raw,
      'task',
      without(sampleRows.task, [
        'manual_include',
        'manual_exclude',
        'last_change_at',
        'terminal_at',
        'archive_slot_at',
        'reopened_at',
        ...POST_0028_TASK,
      ]),
    );
    insertRaw(
      raw,
      'link',
      without(sampleRows.link, ['ticket_key', 'pr_open', 'reopen_hidden_at', 'reopen_pending_at']),
    );
    migrate(raw, real);
    expect(
      raw.prepare('SELECT id, tracker_id, key, manual_include, reopened_at FROM task').all(),
    ).toEqual([{ id: 1, tracker_id: '101', key: 'o/r#101', manual_include: 0, reopened_at: null }]);
    expect(raw.prepare('SELECT task_id, repo, number FROM link').all()).toEqual([
      { task_id: 1, repo: 'x/y', number: 7 },
    ]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('backfills linked PR openness and preserves closed PR history', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 9));
    insertRaw(raw, 'task', without(sampleRows.task, ['reopened_at', ...POST_0028_TASK]));
    insertRaw(raw, 'pr_snapshot', {
      ...without(sampleRows.pr_snapshot, ['closed_recheck_at', 'merged_seen_at']),
      state: 'closed',
    });
    insertRaw(
      raw,
      'link',
      without(sampleRows.link, ['ticket_key', 'pr_open', 'reopen_hidden_at', 'reopen_pending_at']),
    );

    migrate(raw, real);

    expect(raw.prepare('SELECT id, source, ticket_key, pr_open FROM link').all()).toEqual([
      { id: 1, source: sampleRows.link.source, ticket_key: null, pr_open: 0 },
    ]);
    raw
      .prepare(
        `INSERT INTO link (task_id, entity, repo, number, pr_state, source, created_at, pr_open)
       VALUES (1, 'pr', 'x/y', 8, 'active', 'manual', ?, 1)`,
      )
      .run(sampleRows.link.created_at);
    expect(
      raw.prepare('SELECT number, pr_open FROM link WHERE entity = ? ORDER BY number').all('pr'),
    ).toEqual([
      { number: 7, pr_open: 0 },
      { number: 8, pr_open: 1 },
    ]);
    expect(() =>
      raw
        .prepare(
          `INSERT INTO link (task_id, entity, repo, number, pr_state, source, created_at, pr_open)
         VALUES (1, 'pr', 'x/y', 9, 'active', 'manual', ?, 1)`,
        )
        .run(sampleRows.link.created_at),
    ).toThrow();
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps session snapshots and leaves them not confirmed absent', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 10));
    insertRaw(
      raw,
      'session_snapshot',
      without(sampleRows.session_snapshot, ['absent_since', 'finished_at']),
    );

    migrate(raw, real);

    expect(raw.prepare('SELECT id, last_seen, absent_since FROM session_snapshot').all()).toEqual([
      {
        id: sampleRows.session_snapshot.id,
        last_seen: sampleRows.session_snapshot.last_seen,
        absent_since: null,
      },
    ]);
  });

  it('backfills finish times from the last observation for finished sessions only', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    const finished = real.findIndex((m) => m.name === '0027_session_finished_at');
    migrate(raw, real.slice(0, finished));
    const row = without(sampleRows.session_snapshot, ['finished_at']);
    for (const [id, state] of [
      ['running-1', 'running'],
      ['stopped-1', 'stopped'],
      ['completed-1', 'completed'],
    ] as const)
      insertRaw(raw, 'session_snapshot', { ...row, id, state, observed_at: `${id}-at` });

    migrate(raw, real);

    expect(raw.prepare('SELECT id, finished_at FROM session_snapshot ORDER BY id').all()).toEqual([
      { id: 'completed-1', finished_at: 'completed-1-at' },
      { id: 'running-1', finished_at: null },
      { id: 'stopped-1', finished_at: 'stopped-1-at' },
    ]);
  });

  it('backfills token approval times for approved rows only and leaves every last use empty', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    const tokenUse = real.findIndex((m) => m.name === '0016_token_use');
    migrate(raw, real.slice(0, tokenUse));
    insertRaw(raw, 'operator_item', {
      ...sampleRows.operator_item,
      task_id: null,
      block_id: null,
      line_outbox_id: null,
    });
    const legacy = without(sampleRows.operator_token, ['id', 'approved_at', 'last_used_at']);
    const decidedAt = '2026-01-02T03:04:05.000Z';
    for (const [n, status] of ['approved', 'revoked', 'pending'].entries()) {
      insertRaw(raw, 'operator_token', {
        ...legacy,
        name: status,
        hash: String(n).repeat(64),
        status,
        decided_at: status === 'pending' ? null : decidedAt,
      });
    }

    migrate(raw, real);

    expect(
      raw.prepare('SELECT name, approved_at, last_used_at FROM operator_token ORDER BY id').all(),
    ).toEqual([
      { name: 'approved', approved_at: decidedAt, last_used_at: null },
      { name: 'revoked', approved_at: null, last_used_at: null },
      { name: 'pending', approved_at: null, last_used_at: null },
    ]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('preserves shared operator item IDs when upgrading a version 7 store', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 7));
    insertRaw(
      raw,
      'task',
      without(sampleRows.task, [
        'manual_include',
        'manual_exclude',
        'last_change_at',
        'terminal_at',
        'archive_slot_at',
        'reopened_at',
        ...POST_0028_TASK,
      ]),
    );
    insertRaw(
      raw,
      'operator_item',
      without(
        {
          ...sampleRows.operator_item,
          block_id: null,
          line_outbox_id: null,
        },
        ['fingerprint', 'fact_at', 'source', 'priority'],
      ),
    );
    const result = migrate(raw, real.slice(0, 10));
    expect(result).toMatchObject({
      from: 7,
      to: 10,
      applied: ['0008_observation', '0009_operator_tokens', '0010_manual_links'],
    });
    expect(
      raw
        .prepare('SELECT id, item_key, fingerprint, fact_at, source, priority FROM operator_item')
        .all(),
    ).toEqual([
      {
        id: 1,
        item_key: sampleRows.operator_item.item_key,
        fingerprint: null,
        fact_at: null,
        source: null,
        priority: null,
      },
    ]);
    expect(tables(raw)).not.toContain('from_you_item');
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('rebuilds notification with a turn owner', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 11));
    insertRaw(raw, 'task', without(sampleRows.task, ['reopened_at', ...POST_0028_TASK]));
    insertRaw(raw, 'block', without(sampleRows.block, ['project', 'addressee_spur_project']));
    const old = without(
      { ...sampleRows.notification, author_session: null, last_outbox_id: null },
      ['turn_id'],
    );
    insertRaw(raw, 'notification', old);
    insertRaw(raw, 'notification', { ...old, id: 7, source_key: 'removed:1', kind: 'removed' });
    raw.prepare("UPDATE sqlite_sequence SET seq = 20 WHERE name = 'notification'").run();

    migrate(raw, real);

    expect(rows(raw, 'notification')).toEqual([
      { ...old, turn_id: null },
      { ...old, id: 7, source_key: 'removed:1', kind: 'removed', turn_id: null },
    ]);
    const turn = without(sampleRows.turn, ['started_by', 'cancel_confirmed_at']);
    insertRaw(raw, 'turn', { ...turn, closed_at: null, closed_reason: null });
    const insert = (row: Record<string, unknown>) => {
      insertRaw(raw, 'notification', without({ ...old, ...row }, ['id']));
    };
    insert({ source_key: 'turn:1:worker', kind: 'turn', block_id: null, turn_id: 1 });
    expect(
      raw.prepare("SELECT id FROM notification WHERE source_key = 'turn:1:worker'").pluck().get(),
    ).toBe(21);
    expect(() => {
      insert({ source_key: 'turn:1:a', kind: 'turn', block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'turn:1:b', kind: 'turn', turn_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'block:1:c', block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'block:1:d', turn_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('rebuilds notification with a turn reminder kind', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 12));
    insertRaw(raw, 'task', without(sampleRows.task, ['reopened_at', ...POST_0028_TASK]));
    insertRaw(raw, 'block', without(sampleRows.block, ['project', 'addressee_spur_project']));
    insertRaw(raw, 'turn', {
      ...without(sampleRows.turn, ['head_sha', ...POST_0029_TURN]),
      closed_at: null,
      closed_reason: null,
    });
    const block = { ...sampleRows.notification, author_session: null, last_outbox_id: null };
    const turn = { ...block, id: 7, source_key: 'turn:1:worker', kind: 'turn', block_id: null };
    insertRaw(raw, 'notification', block);
    insertRaw(raw, 'notification', { ...turn, turn_id: 1 });
    raw.prepare("UPDATE sqlite_sequence SET seq = 30 WHERE name = 'notification'").run();

    migrate(raw, real);

    expect(rows(raw, 'notification')).toEqual([block, { ...turn, turn_id: 1 }]);
    const insert = (row: Record<string, unknown>) => {
      insertRaw(raw, 'notification', without({ ...block, ...row }, ['id']));
    };
    insert({
      source_key: 'turn:1:reminder:worker-1',
      kind: 'turn_reminder',
      block_id: null,
      turn_id: 1,
    });
    expect(
      raw
        .prepare("SELECT id FROM notification WHERE source_key = 'turn:1:reminder:worker-1'")
        .pluck()
        .get(),
    ).toBe(31);
    expect(() => {
      insert({ source_key: 'turn:1:reminder:a', kind: 'turn_reminder', block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'turn:1:reminder:b', kind: 'turn_reminder', turn_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'turn:1:c', kind: 'turn', block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'block:1:d', turn_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('rebuilds notification with a notice kind', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 43));
    insertRaw(raw, 'task', sampleRows.task);
    insertRaw(raw, 'block', sampleRows.block);
    insertRaw(raw, 'comment', sampleRows.comment);
    insertRaw(raw, 'turn', sampleRows.turn);
    const block = { ...sampleRows.notification, last_outbox_id: null };
    const turn = { ...block, id: 7, source_key: 'turn:1:worker', kind: 'turn', block_id: null };
    insertRaw(raw, 'notification', block);
    insertRaw(raw, 'notification', { ...turn, turn_id: 1 });
    raw.prepare("UPDATE sqlite_sequence SET seq = 70 WHERE name = 'notification'").run();

    migrate(raw, real);

    expect(rows(raw, 'notification')).toEqual([block, { ...turn, turn_id: 1 }]);
    const insert = (row: Record<string, unknown>) => {
      insertRaw(raw, 'notification', without({ ...block, ...row }, ['id']));
    };
    const notice = {
      source_key: 'notice:1:done:2',
      kind: 'notice',
      block_id: null,
      comment_id: sampleRows.comment.id,
      revision: 1,
      role: 'curator',
    };
    insert(notice);
    expect(
      raw.prepare("SELECT id FROM notification WHERE source_key = 'notice:1:done:2'").pluck().get(),
    ).toBe(71);
    expect(() => {
      insert({ ...notice, source_key: 'notice:1:done:3', block_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ ...notice, source_key: 'notice:1:done:4', turn_id: 1 });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ ...notice, source_key: 'notice:1:done:5', task_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      insert({ source_key: 'block:1:e', block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('upgrades current-main project blocks and PR snapshots with only the polling migration', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 18));
    const block = without({ ...sampleRows.block, task_id: null, project: 'proj' }, [
      'addressee_spur_project',
    ]);
    const snapshot = without(sampleRows.pr_snapshot, ['closed_recheck_at', 'merged_seen_at']);
    insertRaw(raw, 'block', block);
    insertRaw(raw, 'pr_snapshot', snapshot);
    const result = migrate(raw, real.slice(0, 19));
    expect(result.applied).toEqual(['0019_pr_polling']);
    expect(rows(raw, 'block')).toEqual([block]);
    expect(rows(raw, 'pr_snapshot')).toEqual([{ ...snapshot, closed_recheck_at: null }]);
    expect(rows(raw, 'source_cost')).toEqual([]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('leaves merge acceptance, ticket reads, and confirmed misses unknown for legacy rows', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 30));
    const pr = without(sampleRows.pr_snapshot, ['merged_seen_at']);
    const ticket = without(sampleRows.ticket_snapshot, ['last_read_at']);
    const miss = without(sampleRows.source_miss, ['confirmed_missing_at']);
    insertRaw(raw, 'task', without(sampleRows.task, ['flow', 'review_owner', 'round_queued']));
    insertRaw(raw, 'pr_snapshot', pr);
    insertRaw(raw, 'ticket_snapshot', ticket);
    insertRaw(raw, 'source_state', sampleRows.source_state);
    insertRaw(raw, 'source_miss', miss);

    expect(migrate(raw, real).applied).toEqual([
      '0031_merge_observation',
      '0032_confirmed_issue_miss',
      '0033_task_flow',
      '0034_review_report',
      '0035_review_owner',
      '0036_review_cancel',
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(rows(raw, 'pr_snapshot')).toEqual([{ ...pr, merged_seen_at: null }]);
    expect(rows(raw, 'ticket_snapshot')).toEqual([{ ...ticket, last_read_at: null }]);
    expect(rows(raw, 'source_miss')).toEqual([{ ...miss, confirmed_missing_at: null }]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('backfills flow dev on task rows written before 0033', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 32));
    const review = {
      ...without(sampleRows.task, ['flow', 'review_owner', 'round_queued']),
      column: 'review',
    };
    const todo = {
      ...without(sampleRows.task, ['flow', 'review_owner', 'round_queued']),
      id: 2,
      tracker_id: '102',
      key: 'o/r#102',
      column: 'todo',
      shadow_column: null,
    };
    insertRaw(raw, 'task', review);
    insertRaw(raw, 'task', todo);

    expect(migrate(raw, real).applied).toEqual([
      '0033_task_flow',
      '0034_review_report',
      '0035_review_owner',
      '0036_review_cancel',
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(rows(raw, 'task')).toEqual([
      { ...review, flow: 'dev', review_owner: 'agent', round_queued: 0 },
      { ...todo, flow: 'dev', review_owner: 'agent', round_queued: 0 },
    ]);
  });

  it('keeps stored turns at 0034 with no round starter and takes one accepted report each', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 33));
    insertRaw(raw, 'task', without(sampleRows.task, ['review_owner', 'round_queued']));
    const turn = without(sampleRows.turn, ['started_by', 'cancel_confirmed_at']);
    insertRaw(raw, 'turn', turn);

    expect(migrate(raw, real).applied).toEqual([
      '0034_review_report',
      '0035_review_owner',
      '0036_review_cancel',
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(rows(raw, 'turn')).toEqual([{ ...turn, started_by: null, cancel_confirmed_at: null }]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);

    const report = sampleRows.review_report;
    insertRaw(raw, 'review_report', report);
    insertRaw(raw, 'review_report', { ...report, id: 2, late: 1 });
    insertRaw(raw, 'review_report', { ...report, id: 3, late: 1 });
    expect(() => {
      insertRaw(raw, 'review_report', { ...report, id: 4 });
    }).toThrow(/UNIQUE/);
    expect(() => {
      insertRaw(raw, 'review_report', { ...report, id: 5, late: 2 });
    }).toThrow(/CHECK/);
  });

  it('makes the agent the review owner of task rows written before 0035', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 34));
    const dev = without(sampleRows.task, ['review_owner', 'round_queued']);
    const reviews = { ...dev, id: 2, tracker_id: 'o/r#12', key: 'o/r#12', flow: 'reviews' };
    insertRaw(raw, 'task', dev);
    insertRaw(raw, 'task', { ...reviews, position: 2 });

    expect(migrate(raw, real).applied).toEqual([
      '0035_review_owner',
      '0036_review_cancel',
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(raw.prepare('SELECT id, flow, review_owner FROM task ORDER BY id').all()).toEqual([
      { id: 1, flow: 'dev', review_owner: 'agent' },
      { id: 2, flow: 'reviews', review_owner: 'agent' },
    ]);
  });

  it('keeps task and turn rows written before 0036 with no queued round and no confirmation', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 35));
    const task = without({ ...sampleRows.task, flow: 'reviews', review_owner: 'operator' }, [
      'round_queued',
    ]);
    const turn = without(sampleRows.turn, ['cancel_confirmed_at']);
    insertRaw(raw, 'task', task);
    insertRaw(raw, 'turn', turn);

    expect(migrate(raw, real).applied).toEqual([
      '0036_review_cancel',
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(rows(raw, 'task')).toEqual([{ ...task, round_queued: 0 }]);
    expect(rows(raw, 'turn')).toEqual([{ ...turn, cancel_confirmed_at: null }]);
    expect(() => raw.prepare('UPDATE task SET round_queued = 2').run()).toThrow(/CHECK/);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps outbox rows written before 0037 with no space', () => {
    const { raw } = rawDb(join(tempDir(), 'board.db'));
    migrate(raw, real.slice(0, 36));
    const outbox = { ...without(sampleRows.outbox, ['space']), kind: 'feed.line' };
    insertRaw(raw, 'outbox', outbox);

    expect(migrate(raw, real).applied).toEqual([
      '0037_outbox_space',
      '0038_session_stop_reason',
      '0039_block_hold',
      '0040_block_watch',
      '0041_block_pr_watch',
      '0042_integration_token',
      '0043_submission_stale_head',
      '0044_notification_notice',
    ]);
    expect(rows(raw, 'outbox')).toEqual([{ ...outbox, space: null }]);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('rebuilds block, comment and notification for a project-level block', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 17));
    insertRaw(raw, 'task', without(sampleRows.task, POST_0028_TASK));
    const block = without(sampleRows.block, ['project', 'addressee_spur_project']);
    insertRaw(raw, 'block', block);
    insertRaw(raw, 'comment', sampleRows.comment);
    insertRaw(raw, 'turn', without(sampleRows.turn, POST_0029_TURN));
    const notification = { ...sampleRows.notification, last_outbox_id: null, turn_id: null };
    insertRaw(raw, 'notification', notification);
    raw.prepare("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'block'").run();
    raw.prepare("UPDATE sqlite_sequence SET seq = 50 WHERE name = 'comment'").run();
    raw.prepare("UPDATE sqlite_sequence SET seq = 60 WHERE name = 'notification'").run();

    migrate(raw, real);

    expect(rows(raw, 'block')).toEqual([{ ...block, project: null, addressee_spur_project: null }]);
    expect(rows(raw, 'comment')).toEqual([sampleRows.comment]);
    expect(rows(raw, 'notification')).toEqual([notification]);
    const add = (table: string, row: Record<string, unknown>) => {
      insertRaw(raw, table, without(row, ['id']));
    };
    const lastId = (table: string) =>
      raw.prepare(`SELECT max(id) FROM ${table}`).pluck().get() as number;
    add('block', { ...block, task_id: null, project: 'proj' });
    expect(lastId('block')).toBe(41);
    add('comment', { ...sampleRows.comment, task_id: null, block_id: 41 });
    expect(lastId('comment')).toBe(51);
    add('notification', {
      ...notification,
      source_key: 'answer:51:1',
      task_id: null,
      block_id: 41,
      comment_id: 51,
    });
    expect(lastId('notification')).toBe(61);
    expect(() => {
      add('block', { ...block, project: 'proj' });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      add('block', { ...block, task_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      add('comment', { ...sampleRows.comment, task_id: null, block_id: null });
    }).toThrow(/CHECK constraint failed/);
    expect(() => {
      add('notification', {
        ...notification,
        source_key: 'turn:1:none',
        kind: 'turn',
        task_id: null,
        block_id: null,
        turn_id: 1,
      });
    }).toThrow(/CHECK constraint failed/);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps v19 blocks with no addressed Spur project', () => {
    const dir = tempDir();
    const { raw } = rawDb(join(dir, 'board.db'));
    migrate(raw, real.slice(0, 19));
    insertRaw(raw, 'task', without(sampleRows.task, POST_0028_TASK));
    const block = without(sampleRows.block, ['addressee_spur_project']);
    insertRaw(raw, 'block', block);
    insertRaw(raw, 'block', { ...block, id: 2, task_id: null, project: 'proj' });

    migrate(raw, real.slice(0, 20));

    expect(rows(raw, 'block')).toEqual([
      { ...block, addressee_spur_project: null },
      { ...block, id: 2, task_id: null, project: 'proj', addressee_spur_project: null },
    ]);
    insertRaw(raw, 'block', { ...block, id: 3, addressee_spur_project: 'stand-curator' });
    expect(rows(raw, 'block').at(-1)).toMatchObject({ addressee_spur_project: 'stand-curator' });
  });

  it('refuses a database newer than the code', () => {
    const dir = tempDir();
    const file = join(dir, 'board.db');
    // SQLite's default rollback-journal mode: switching it to WAL would rewrite the header.
    const fixture = new Database(file);
    fixture.exec('CREATE TABLE future (x INTEGER)');
    fixture.pragma('user_version = 99');
    fixture.close();
    const hash = sha256(readFileSync(file));

    expect(() => openStore(file)).toThrow(/v99/);

    expect(readdirSync(dir)).toEqual(['board.db']);
    expect(sha256(readFileSync(file))).toBe(hash);
  });

  it('backs up an unversioned file that already holds data', () => {
    const dir = tempDir();
    const file = join(dir, 'board.db');
    const fixture = new Database(file);
    fixture.exec('CREATE TABLE stray (x INTEGER); INSERT INTO stray VALUES (1);');
    fixture.close();

    const store = openStore(file);
    cleanup.push(() => store.close());

    expect(store.migration.from).toBe(0);
    expect(store.migration.backup).not.toBeNull();
    expect(backups(dir)).toHaveLength(1);
    const copy = new Database(join(dir, backups(dir)[0] ?? ''), { readonly: true });
    cleanup.push(() => copy.close());
    expect(copy.prepare('SELECT x FROM stray').pluck().all()).toEqual([1]);
  });

  it('keeps only the newest KEEP_BACKUPS backups after repeated upgrades', async () => {
    const dir = tempDir();
    chmodSync(dir, 0o755);
    const { raw, db } = rawDb(join(dir, 'board.db'));
    migrate(raw, real);
    await insertSampleRows(db);
    const decoys = [
      'board.db.v1.20200101T000000000Z.bak.partial',
      'other.db.v1.20200101T000000000Z.bak',
      'board.db.v1.x.bak',
    ];
    for (const name of decoys) writeFileSync(join(dir, name), 'decoy');
    const chain = steps(KEEP_BACKUPS + 2);

    let last: string | null = null;
    withUmask(0o022, () => {
      for (let i = 1; i <= chain.length; i++) {
        last = migrate(raw, [...real, ...chain.slice(0, i)]).backup;
      }
    });

    const kept = boardBackups(dir);
    const versions = kept
      .map((name) => Number(/^board\.db\.v(\d+)\./.exec(name)?.[1]))
      .sort((a, b) => a - b);
    expect(versions).toEqual(
      Array.from({ length: KEEP_BACKUPS }, (_, i) => latest + chain.length - KEEP_BACKUPS + i),
    );
    expect(last).not.toBeNull();
    expect(kept.map((name) => join(dir, name))).toContain(last);
    for (const name of kept) expect(mode(join(dir, name))).toBe(0o600);
    for (const name of decoys) expect(existsSync(join(dir, name))).toBe(true);
  });

  it('never prunes the backup it just wrote when older backups carry later stamps', async () => {
    const dir = tempDir();
    const { raw, db } = rawDb(join(dir, 'board.db'));
    migrate(raw, real);
    await insertSampleRows(db);
    const future = (k: number): string => `board.db.v1.2999010${String(k)}T000000000Z.bak`;
    for (let k = 1; k <= KEEP_BACKUPS; k++) writeFileSync(join(dir, future(k)), 'old');

    const result = migrate(raw, [...real, ...steps(1)]);

    expect(result.backup).not.toBeNull();
    expect(existsSync(result.backup ?? '')).toBe(true);
    expect(boardBackups(dir)).toHaveLength(KEEP_BACKUPS);
    expect(existsSync(join(dir, future(1)))).toBe(false);
    for (let k = 2; k <= KEEP_BACKUPS; k++) expect(existsSync(join(dir, future(k)))).toBe(true);
  });

  it('leaves a directory and a symlink with a backup name untouched', () => {
    const dir = tempDir();
    const outside = tempDir();
    const target = join(outside, 'target');
    writeFileSync(target, 'not a backup');
    chmodSync(target, 0o644);
    const folder = join(dir, 'board.db.v1.29990101T000000000Z.bak');
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    const link = join(dir, 'board.db.v1.29990102T000000000Z.bak');
    symlinkSync(target, link);
    const stamp = (k: number): string => `board.db.v1.2020010${String(k)}T000000000Z.bak`;
    for (let k = 1; k <= KEEP_BACKUPS; k++) writeFileSync(join(dir, stamp(k)), 'old');

    pruneBackups(join(dir, 'board.db'));

    expect(statSync(folder).isDirectory()).toBe(true);
    expect(mode(folder)).toBe(0o755);
    expect(readlinkSync(link)).toBe(target);
    expect(mode(target)).toBe(0o644);
    for (let k = 1; k <= KEEP_BACKUPS; k++) expect(mode(join(dir, stamp(k)))).toBe(0o600);
  });

  // Root can unlink files in a read-only directory, so the removal would not fail.
  it.skipIf(process.getuid?.() === 0)('keeps going when an old backup cannot be removed', () => {
    const dir = tempDir();
    const stamp = (k: number): string => `board.db.v1.2020010${String(k)}T000000000Z.bak`;
    for (let k = 1; k <= KEEP_BACKUPS + 1; k++) {
      writeFileSync(join(dir, stamp(k)), 'old');
      chmodSync(join(dir, stamp(k)), 0o644);
    }
    chmodSync(dir, 0o555);
    try {
      expect(() => {
        pruneBackups(join(dir, 'board.db'));
      }).not.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }

    expect(existsSync(join(dir, stamp(1)))).toBe(true);
    for (let k = 1; k <= KEEP_BACKUPS + 1; k++) expect(mode(join(dir, stamp(k)))).toBe(0o600);
  });

  it('rejects a gap or a misnamed migration file', () => {
    const gap = tempDir();
    writeFileSync(join(gap, '0001_a.sql'), 'SELECT 1;');
    writeFileSync(join(gap, '0003_b.sql'), 'SELECT 1;');
    expect(() => readMigrations(pathToFileURL(`${gap}/`))).toThrow(/0003_b/);

    const misnamed = tempDir();
    writeFileSync(join(misnamed, '1_bad.sql'), 'SELECT 1;');
    expect(() => readMigrations(pathToFileURL(`${misnamed}/`))).toThrow(/1_bad\.sql/);
  });
});

describe('migration pins', () => {
  // sha256 of each migration file's raw bytes. A pinned file never changes: add a new file
  // and its pin instead. Changing the pin of an existing file is a review blocker.
  const PINS: Record<string, string> = {
    '0026_submission_basis.sql': '328f5b70f2e9a32c52a7a9f04d1f8755d9282e20255db1ffd61c73961afb0745',
    '0027_session_finished_at.sql':
      'd1b873b8fb0a02f3c1d0b2bdf9891b04906e9949071d950812d6e9ddd1819b79',
    '0028_source_mirror.sql': '4553449e520b89f35764593f000e16a4907db7216da720017c44fe457f4a241d',
    '0029_task_position.sql': 'e940f9c1a7bf653e4f66aa307b65bb73b3ba7ac68628ed2e44524305a2b2e43e',
    '0030_turn_wait.sql': '12f7d7510a24deef864539a74b73120529f9432a54fa96d2dfce578963a4137d',
    '0031_merge_observation.sql':
      '7582eaa9a04cca11ac22ede9b35289a0b6c7a1b508b9f69efcea210ae28557c0',
    '0032_confirmed_issue_miss.sql':
      '38855964960391ee7a4ac4cd5e57b6952752be6ce8f1455776721663af7dd706',
    '0033_task_flow.sql': 'c67b4a545a69ed5db86cc9532967f263305dec18c250b460bd6d6b0b76c457ec',
    '0034_review_report.sql': '11fb19f901b700a096e21760e7e9ca2c375a1a97e5fbd84679ec112a181e008b',
    '0035_review_owner.sql': '87f283a12a125622293f1b9fc3839c493552ca3f07cd06c9371fdbbfe19f6d7c',
    '0036_review_cancel.sql': 'b347e682ffe584ddee484ce261cf7606a55a026fc5e0b48c7dd455d4e9c2d90f',
    '0037_outbox_space.sql': '5f3de1c62b9d9bc7293c9eaac0d70e34ace26e7d6befc0d41b6a2c71c3a53d16',
    '0038_session_stop_reason.sql':
      '8497ebd738338fe767cb275e5cefc55bec1bbd1b67764eb2d77df9248e0ef3b8',
    '0039_block_hold.sql': 'fd084f21e54617e20d630b18ae9a2e79538d3c2a266afd60850ed57785b4bd94',
    '0040_block_watch.sql': '2a72eff763cd62d6b765bcea8917179eeaf69df558bac9d0b14658da1cf3928b',
    '0042_integration_token.sql':
      'f50bb0649af375feda5905e3d6e087d7c9572bf54586e22d87e796a26eddf4d0',
    '0041_block_pr_watch.sql': '3c9f5ec16c2069c497b33a4ce83be3ebf3327a7cb354ad5fd674f09ad2b01939',
    '0043_submission_stale_head.sql':
      'ea603d8b079702583c08df829ca1163946f6a61ff6168823c67988b519ecd13c',
    '0044_notification_notice.sql':
      'af6dc32f92adb1ac7b98c2c4a36161ac6b0be6f6e089a5507be380d9d0193648',
    '0019_pr_polling.sql': '17e2b7964c72320f484ae05ae54e68f5964ebc06ea6c5e014013d13f2060d198',
    '0001_init.sql': 'b92894c23ff9a04e97e034ff9b2787f7be48660538dd861119e570ce1ab86f10',
    '0002_delivery.sql': '52180cad0a4577d8ad6a60eca748116f4ccd61142115581a3c9ea3a72d2cfa1d',
    '0003_delivery_search.sql': '3e915831a61930771096e91e17273a933cd8b5c2476aaec1c2d23b5f4fc2c755',
    '0004_attempt_started.sql': 'e2f659d551e9aaca510f1b84735eb451d8c8eac7bc8a4eeedd22487545f6f1f2',
    '0005_doorbells_items.sql': '6d1a269b593d0f6b342a73761f1a756a94a6c9c2a5c983c191a627654b097570',
    '0006_notification_exhausted.sql':
      '64139694f1bde3e61d7c1b67ebc9eb4858c3974bdd72f84306ac3837f7d8de96',
    '0007_inbound_item_event.sql':
      '205aad5987530bce0bd2a96ec5ce836cf76b176e366e27735d1fff692650b8eb',
    '0008_observation.sql': '4bde8ddb6da6dbffa22f270fc8b442c9670bef51ef106e2600bcbba958ecd2eb',
    '0009_operator_tokens.sql': [
      '4a34cd8b138b546fcf1817d510d16639',
      '712f01c6d65901a62e2a199b770ee62a',
    ].join(''),
    '0010_manual_links.sql': '40142af689b91dd9ffbf835baa831534a91498bce4685299b3c66ff45513bbee',
    '0011_session_absent_since.sql':
      '6522f14d6984e4c0af5b1330b5bc7acacee97906e59d20a08f0437fe551d7c46',
    '0012_turn.sql': '181f5fbcc24e1af558471ceaecf76589c314f26813742b057ed84c68f4ea9a8d',
    '0013_turn_reminder.sql': '5843346871e99e0de1fd655f0402fb162dab583318a24c0baf51c7504b71053b',
    '0014_dispatcher.sql': 'cbb8ee72ad4fff5bb1eeeaff95eebf93da3e92d902e42eee3e69d98aec11a2b5',
    '0015_pr_continuation.sql': '2fd21d20e35cde02d2a35e643bac89506cf4effa504f1c71dfd4743061cbe1db',
    '0016_token_use.sql': [
      'dbc43e7c4f826d595267381f9c434401',
      '574215417800ac7113209a2ec91d65db',
    ].join(''),
    '0017_comment_conversation_message.sql':
      'b9be273061ec21c56ad54951dddfe2ee02a76887360ff956a4eba1666770de71',
    '0018_project_block.sql': '995c4435c6a2eff15b37e60e3b70a456b1bda4491ffdb1163cf2ce4c152ff64a',
    '0020_block_addressee_spur.sql':
      'e3fd7107df695a14678a4a8c2a47678996a7e62bf54c884987fb12c9cd3f2a33',
    '0021_submission_pending.sql':
      '20a8c5ae40faa72dd3e58b2dd99ad1b3cea6035cdc8a63c3f18708483fd42cc7',
    '0022_pr_ticket_key.sql': [
      '3fcbc414d17b541af259532a21ea7f0c',
      '0c9118e6801ec43095111b36d3547385',
    ].join(''),
    '0023_source_budget.sql': '30465faed50ff53978f63fcb75892f3add6d6f26bb74a1ea1bbfad3d2d4ce8bd',
    '0024_event_via.sql': 'e46ef205ce6b4f36fe83f986ef652db36c1a455b62533aaa5360d30e6055c69a',
    '0025_source_default_branch.sql':
      '27cc78e3cda93f6491a6e13affb416c60d49c03b51d9442188eeb6a97cf355a1',
  };

  interface MigrationFile {
    name: string;
    bytes: Buffer;
  }

  function checkPins(files: MigrationFile[], pins: Record<string, string>): string[] {
    const problems: string[] = [];
    for (const { name, bytes } of files) {
      const actual = sha256(bytes);
      const pinned = pins[name];
      if (pinned === undefined) {
        problems.push(`${name} has no pin; add '${name}': '${actual}' to PINS with the file`);
      } else if (pinned !== actual) {
        problems.push(
          `${name} changed (sha256 ${actual}, pinned ${pinned}); migrations are forward only: restore the file and add a new one`,
        );
      }
    }
    const names = new Set(files.map((file) => file.name));
    for (const name of Object.keys(pins)) {
      if (!names.has(name)) problems.push(`${name} is pinned but missing`);
    }
    return problems;
  }

  it('flags edited, missing and unpinned files and accepts a new file with its pin', () => {
    const a = { name: '0001_a.sql', bytes: Buffer.from('CREATE TABLE a (x INTEGER);\n') };
    const b = { name: '0002_b.sql', bytes: Buffer.from('CREATE TABLE b (x INTEGER);\n') };
    const pins = { [a.name]: sha256(a.bytes) };

    const edited = checkPins([{ ...a, bytes: Buffer.from('CREATE TABLE a (y INTEGER);\n') }], pins);
    expect(edited).toHaveLength(1);
    expect(edited[0]).toContain(a.name);

    const missing = checkPins([], pins);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain(a.name);

    const unpinned = checkPins([a, b], pins);
    expect(unpinned).toHaveLength(1);
    expect(unpinned[0]).toContain(`'${b.name}': '${sha256(b.bytes)}'`);

    expect(checkPins([a, b], { ...pins, [b.name]: sha256(b.bytes) })).toEqual([]);
  });

  it('matches every committed migration file', () => {
    const files = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .map((name) => ({ name, bytes: readFileSync(new URL(name, migrationsDir)) }));
    expect(files.length).toBeGreaterThan(0);
    expect(checkPins(files, PINS)).toEqual([]);
  });
});
