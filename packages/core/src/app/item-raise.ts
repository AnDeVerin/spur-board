// Operator item raising without the outbox, so the outbox can raise a blocked-post item.
import { RESERVED_PROJECT, type Action, type ActorId } from '@spur-board/contracts';
import type { Row } from '../store/schema.ts';
import { hasRetryButton, ITEM_POLICY, itemLineText, type ItemKind } from '../domain/fromYou.ts';
import { emit, type Trx } from './board-utils.ts';

/** Display label of a feed line with no task; not part of the line's identity. */
export const TASKLESS_FEED_KEY = 'spur-board';
/** Link of an item with no task to open. */
export const TASKLESS_ITEM_URL = 'https://github.com';

export async function journal(
  trx: Trx,
  item: Row<'operator_item'>,
  kind: 'from_you_raised' | 'from_you_cleared',
  at: Date,
  rule?: string,
  actor: ActorId = 'system',
): Promise<void> {
  const task =
    item.task_id === null
      ? undefined
      : await trx
          .selectFrom('task')
          .select(['project'])
          .where('id', '=', item.task_id)
          .executeTakeFirstOrThrow();
  await emit(
    trx,
    kind,
    task?.project ?? RESERVED_PROJECT,
    item.task_id,
    at.toISOString(),
    {
      item: `I${String(item.id)}`,
      ...(kind === 'from_you_raised' && rule !== undefined ? { rule } : {}),
    },
    actor,
  );
}

/** Every item line gets Close, after Retry when its kind has a retry action. */
function itemActions(itemId: number, kind: ItemKind): Action[] {
  const id = String(itemId);
  const close = { id: `item:${id}:close`, label: 'Close' };
  if (ITEM_POLICY[kind].buttons === 'approve_deny') {
    return [
      { id: `token:${id}:approve`, label: 'Approve' },
      { id: `token:${id}:deny`, label: 'Deny' },
      close,
    ];
  }
  return hasRetryButton(kind) ? [{ id: `item:${id}:retry`, label: 'Retry' }, close] : [close];
}

export type RaiseItemInput = {
  itemKey: string;
  kind: ItemKind;
  text: string;
  url: string;
  taskId: number | null;
  blockId: number | null;
  at: Date;
  fingerprint?: string;
  factAt?: string | null;
  source?: string | null;
  /** Overrides the kind's policy priority. */
  priority?: number;
  rule?: string;
};

/** The feed-line writer, injected so this module does not import the outbox. */
type WriteLine = (
  trx: Trx,
  input: {
    itemId: number;
    itemKey: string;
    raise: number;
    key: string;
    text: string;
    title: string;
    url: string;
    taskId: number | null;
    actions?: readonly Action[];
    at: Date;
  },
) => Promise<number | null>;

/**
 * Write the feed line of an active item of `kind` through `writeLine` and link it to the item; returns the
 * item, unchanged when `writeLine` writes no row.
 */
export async function writeItemLine(
  trx: Trx,
  item: Row<'operator_item'>,
  kind: ItemKind,
  at: Date,
  writeLine: WriteLine,
): Promise<Row<'operator_item'>> {
  const task =
    item.task_id === null
      ? null
      : await trx
          .selectFrom('task')
          .select('key')
          .where('id', '=', item.task_id)
          .executeTakeFirstOrThrow();
  const key = task?.key ?? TASKLESS_FEED_KEY;
  const text = itemLineText(item);
  const line = await writeLine(trx, {
    itemId: item.id,
    itemKey: item.item_key,
    raise: item.raise_no,
    key,
    text,
    title: `${key}: ${text}`,
    url: item.url,
    taskId: item.task_id,
    actions: itemActions(item.id, kind),
    at,
  });
  if (line === null) return item;
  return trx
    .updateTable('operator_item')
    .set({ line_outbox_id: line })
    .where('id', '=', item.id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

/**
 * Raise one item generation; `writeLine` enqueues its feed line. A repeated raise of an active
 * key is idempotent.
 */
export async function raiseItemWith(
  trx: Trx,
  input: RaiseItemInput,
  writeLine: WriteLine,
): Promise<Row<'operator_item'>> {
  const active = await trx
    .selectFrom('operator_item')
    .selectAll()
    .where('item_key', '=', input.itemKey)
    .where('cleared_at', 'is', null)
    .executeTakeFirst();
  if (active !== undefined) return active;
  const previous = await trx
    .selectFrom('operator_item')
    .select('raise_no')
    .where('item_key', '=', input.itemKey)
    .orderBy('raise_no', 'desc')
    .executeTakeFirst();
  let item = await trx
    .insertInto('operator_item')
    .values({
      item_key: input.itemKey,
      raise_no: (previous?.raise_no ?? 0) + 1,
      kind: input.kind,
      text: input.text,
      url: input.url,
      task_id: input.taskId,
      block_id: input.blockId,
      raised_at: input.at.toISOString(),
      cleared_at: null,
      line_outbox_id: null,
      fingerprint: input.fingerprint ?? null,
      fact_at: input.factAt ?? null,
      source: input.source ?? null,
      priority: input.priority ?? ITEM_POLICY[input.kind].priority,
      inbound_event_json: null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await journal(trx, item, 'from_you_raised', input.at, input.rule);
  if (ITEM_POLICY[input.kind].feed)
    item = await writeItemLine(trx, item, input.kind, input.at, writeLine);
  return item;
}
