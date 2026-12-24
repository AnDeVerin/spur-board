import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LINK_SOURCES, SESSION_LINK_ROLES } from '@spur-board/contracts';
import Database from 'better-sqlite3';
import { sql, type Insertable } from 'kysely';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z, ZodError } from 'zod';
import { openStore, parseJson, toJson, type Store, type Tables } from '../../src/index.ts';
import { migrate, migrationsDir, readMigrations } from '../../src/store/migrate.ts';
import { rawDatabase } from '../support/store.ts';
import { warnSkippedOnce, type SkippedRow } from '../../src/store/json.ts';
import { insertSampleRows, sampleRows, tableNames } from './sample-rows.ts';

const open: Store[] = [];

function freshStore(): { store: Store; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'core-store-')), 'board.db');
  const store = openStore(file);
  open.push(store);
  return { store, file };
}

afterEach(async () => {
  for (const store of open.splice(0)) await store.close();
});

async function pragma(store: Store, name: string): Promise<unknown> {
  const { rows } = await sql<Record<string, unknown>>`PRAGMA ${sql.raw(name)}`.execute(store.db);
  return Object.values(rows[0] ?? {})[0];
}

function mode(file: string): number {
  return statSync(file).mode & 0o777;
}

describe('openStore', () => {
  it('keeps the database, its WAL and SHM files and its backups owner-only under umask 022 in a 0755 directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-store-'));
    chmodSync(dir, 0o755);
    const previous = process.umask(0o022);
    try {
      // A new file: SQLite would create it and its sidecars 0644 under this umask.
      const fresh = join(dir, 'fresh.db');
      const store = openStore(fresh);
      await insertSampleRows(store.db);
      // Before close: closing the last connection deletes -wal and -shm.
      for (const file of [fresh, `${fresh}-wal`, `${fresh}-shm`]) expect(mode(file)).toBe(0o600);
      await store.close();

      // An existing database whose files are all 0644, held open so -wal and -shm stay.
      const file = join(dir, 'board.db');
      const raw = rawDatabase(file);
      try {
        migrate(raw, readMigrations(migrationsDir));
        raw.exec('CREATE TABLE extra (x INTEGER); INSERT INTO extra VALUES (1);');
        const backup = join(dir, 'board.db.v1.20200101T000000000Z.bak');
        writeFileSync(backup, 'old');
        const all = [file, `${file}-wal`, `${file}-shm`, backup];
        for (const path of all) chmodSync(path, 0o644);

        const reopened = openStore(file);
        try {
          for (const path of all) expect(mode(path)).toBe(0o600);
          await sql`SELECT 1`.execute(reopened.db);
        } finally {
          await reopened.close();
        }
      } finally {
        raw.close();
      }
    } finally {
      process.umask(previous);
    }
  });

  it('sets WAL, NORMAL sync, foreign keys and busy timeout on open', async () => {
    const { store } = freshStore();
    expect(await pragma(store, 'journal_mode')).toBe('wal');
    expect(await pragma(store, 'synchronous')).toBe(1);
    expect(await pragma(store, 'foreign_keys')).toBe(1);
    expect(await pragma(store, 'busy_timeout')).toBe(5000);
  });

  it('round-trips one row per table', async () => {
    const { store } = freshStore();
    await insertSampleRows(store.db);
    for (const table of tableNames) {
      expect(await store.db.selectFrom(table).selectAll().execute()).toEqual([sampleRows[table]]);
      const { rows } = await sql<{
        name: string;
      }>`select name from pragma_table_info(${table})`.execute(store.db);
      expect(rows.map((row) => row.name)).toEqual(Object.keys(sampleRows[table]));
    }
    expect(Object.keys(sampleRows.submission)).toEqual([
      'id',
      'task_id',
      'column',
      'epoch',
      'commit_sha',
      'author',
      'submitted_at',
      'note',
      'voided_at',
      'pr_repo',
      'pr_number',
      'pending_until',
      'basis',
      'source_sha',
      'basis_reason',
      'tested_source_id',
      'stale_head_sha',
    ]);
  });

  it('enforces the unique keys', async () => {
    const { store } = freshStore();
    const { db } = store;
    await insertSampleRows(db);
    const t2 = { ...sampleRows.task, id: 2, tracker_id: '102', key: 'o/r#102' };
    await db.insertInto('task').values(t2).execute();
    const prLink = (
      taskId: number,
      repo: string,
      number: number,
      prState: 'active' | 'conflict',
      banned: 0 | 1 = 0,
    ): Insertable<Tables['link']> => ({
      task_id: taskId,
      entity: 'pr',
      repo,
      number,
      pr_state: prState,
      pr_open: 1,
      source: LINK_SOURCES[0],
      banned,
      created_at: t2.created_at,
    });
    const sessionLink = (sessionId: string): Insertable<Tables['link']> => ({
      task_id: t2.id,
      entity: 'session',
      session_id: sessionId,
      role: SESSION_LINK_ROLES[0],
      source: LINK_SOURCES[0],
      banned: 0,
      created_at: t2.created_at,
    });
    await db
      .insertInto('link')
      .values(prLink(t2.id, 'o/r', 1, 'active'))
      .execute();
    await db.insertInto('link').values(sessionLink('s1')).execute();

    const rejected = [
      db.insertInto('command').values({ ...sampleRows.command, operation: 'other' }),
      db.insertInto('outbox').values({ ...sampleRows.outbox, id: 2 }),
      db.insertInto('link').values(prLink(t2.id, 'o/r', 2, 'active')),
      db.insertInto('link').values(prLink(t2.id, 'o/r', 1, 'conflict')),
      db.insertInto('link').values(sessionLink('s1')),
      // NULL identities would slip past the unique indexes; the CHECKs stop them.
      db.insertInto('link').values({ ...prLink(t2.id, 'o/r', 5, 'conflict'), repo: null }),
      db.insertInto('link').values({ ...prLink(t2.id, 'o/r', 6, 'conflict'), number: null }),
      db.insertInto('link').values({ ...prLink(t2.id, 'o/r', 7, 'conflict'), pr_state: null }),
      db.insertInto('link').values({ ...sessionLink('s3'), session_id: null }),
      db.insertInto('conversation').values({ ...sampleRows.conversation, space: 'feed' }),
      db.insertInto('transport_health').values({ ...sampleRows.transport_health, reason: 'down' }),
      db.insertInto('space_slot').values(sampleRows.space_slot),
    ];
    for (const query of rejected) {
      await expect(query.execute()).rejects.toMatchObject({
        code: expect.stringMatching(/^SQLITE_CONSTRAINT_/) as unknown,
      });
    }

    await db
      .insertInto('link')
      .values(prLink(t2.id, 'o/r', 3, 'conflict'))
      .execute();
    await db
      .insertInto('link')
      .values(prLink(t2.id, 'o/r', 4, 'active', 1))
      .execute();
    await db.insertInto('link').values(sessionLink('s2')).execute();
    await db
      .insertInto('link')
      .values(prLink(sampleRows.link.task_id, 'o/r', 1, 'conflict'))
      .execute();
    // Idempotency keys belong to the caller: another agent may reuse the same key.
    await db
      .insertInto('command')
      .values({ ...sampleRows.command, actor: 'agent:proj/sess-2' })
      .execute();
    await db
      .insertInto('submission')
      .values({ ...sampleRows.submission, id: 2, commit_sha: 'c'.repeat(40) })
      .execute();
    expect(await db.selectFrom('submission').select('id').execute()).toHaveLength(2);
    // Conversation refs are unique per gateway only; health and slots are per (gateway, space).
    await db
      .insertInto('conversation')
      .values({ ...sampleRows.conversation, gateway: 'fake-telegram-like' })
      .execute();
    await db
      .insertInto('transport_health')
      .values({ ...sampleRows.transport_health, space: 'feed' })
      .execute();
    expect(await db.selectFrom('conversation').select('ref').execute()).toHaveLength(2);
    expect(await db.selectFrom('transport_health').select('space').execute()).toHaveLength(2);
    await db
      .insertInto('space_slot')
      .values({ ...sampleRows.space_slot, space: 'feed' })
      .execute();
    expect(await db.selectFrom('space_slot').select('space').execute()).toHaveLength(2);
  });
});

describe('store.transaction', () => {
  it('commits on return and holds the write lock from BEGIN', async () => {
    const { store, file } = freshStore();
    await store.transaction(async (trx) => {
      const probe = new Database(file, { timeout: 0 });
      try {
        expect(() => probe.exec('BEGIN IMMEDIATE')).toThrow(
          expect.objectContaining({ code: 'SQLITE_BUSY' }),
        );
      } finally {
        probe.close();
      }
      await trx.insertInto('meta').values(sampleRows.meta).execute();
    });
    const reader = new Database(file, { readonly: true });
    try {
      expect(reader.prepare('select * from meta').all()).toEqual([sampleRows.meta]);
    } finally {
      reader.close();
    }
  });

  it('rolls back a write when the function throws', async () => {
    const { store } = freshStore();
    const failure = new Error('boom');
    await expect(
      store.transaction(async (trx) => {
        await trx.insertInto('meta').values(sampleRows.meta).execute();
        throw failure;
      }),
    ).rejects.toBe(failure);
    const { count } = await store.db
      .selectFrom('meta')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();
    expect(count).toBe(0);
  });
});

describe('JSON columns', () => {
  it('parseJson and toJson reject values that fail the schema', () => {
    const schema = z.object({ n: z.int() });
    expect(() => parseJson(schema, '{"n":"x"}')).toThrow(ZodError);
    expect(() => parseJson(schema, '{"n":')).toThrow(SyntaxError);
    expect(() => toJson(schema, { n: 1.5 })).toThrow(ZodError);
    expect(parseJson(schema, toJson(schema, { n: 3 }))).toEqual({ n: 3 });
  });

  it('warnSkippedOnce reports each table, column and row once, without the stored value', () => {
    const schema = z.strictObject({ n: z.int(), m: z.object({ k: z.string() }) });
    const error = schema.safeParse({ n: 'secret-value', m: { k: 1 }, extra: true }).error;
    if (error === undefined) throw new Error('expected a parse error');
    const warn = vi.fn();
    const report = warnSkippedOnce(warn);
    report('outbox', 'payload', 1, error);
    report('outbox', 'payload', '1', error);
    report('outbox', 'external_ref', 1, error);
    report('source_miss', 'ref', 'github pr:x/y#7', error);
    expect(warn.mock.calls.map(([fields]: unknown[]) => fields)).toEqual([
      expect.objectContaining({ table: 'outbox', column: 'payload', row: '1' }),
      expect.objectContaining({ table: 'outbox', column: 'external_ref', row: '1' }),
      expect.objectContaining({ table: 'source_miss', column: 'ref', row: 'github pr:x/y#7' }),
    ]);
    expect(warn.mock.calls[0]).toEqual([
      {
        table: 'outbox',
        column: 'payload',
        row: '1',
        issues: [
          { path: 'n', code: 'invalid_type' },
          { path: 'm.k', code: 'invalid_type' },
          { path: '', code: 'unrecognized_keys' },
        ],
      },
      'stored JSON does not match its schema',
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-value');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('extra');
    expect(() => {
      warnSkippedOnce(undefined)('outbox', 'payload', 1, error);
    }).not.toThrow();
  });

  it('warnSkippedOnce swallows a throwing warn and reports that row again later', () => {
    const error = z.object({ n: z.int() }).safeParse({ n: 'x' }).error;
    if (error === undefined) throw new Error('expected a parse error');
    const warn = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('log destination failed');
      })
      .mockImplementation(() => undefined);
    const report = warnSkippedOnce(warn);
    expect(() => {
      report('outbox', 'payload', 1, error);
    }).not.toThrow();
    report('outbox', 'payload', 1, error);
    report('outbox', 'payload', 1, error);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('warnSkippedOnce takes a synchronous warn only, so a rejection cannot escape its catch', () => {
    type Warn = Parameters<typeof warnSkippedOnce>[0];
    expectTypeOf<(fields: SkippedRow, message: string) => Promise<void>>().not.toExtend<Warn>();
    expectTypeOf<(fields: SkippedRow, message: string) => void>().not.toExtend<Warn>();
    expectTypeOf<(fields: SkippedRow, message: string) => undefined>().toExtend<Warn>();
  });
});
