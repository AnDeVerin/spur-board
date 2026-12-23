import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../store/store.ts';

const KEY = 'board_id';
const boardIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * This Board's persistent random id, in meta `board_id`: created on the first call, the same on
 * every later one, after a restart too. It tells this Board's messages apart from another Board's
 * with the same outbox key, such as in a session provider's `Idempotency-Key`. A release without
 * it never reads the row.
 */
export function readBoardId(store: Store): Promise<string> {
  return store.transaction(async (trx) => {
    await trx
      .insertInto('meta')
      .values({ key: KEY, value: JSON.stringify(randomBytes(16).toString('hex')) })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
    const row = await trx
      .selectFrom('meta')
      .select('value')
      .where('key', '=', KEY)
      .executeTakeFirstOrThrow();
    return boardIdSchema.parse(JSON.parse(row.value));
  });
}
