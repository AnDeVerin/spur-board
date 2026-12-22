import { scanTransaction } from './secrets.ts';
import { createHash } from 'node:crypto';
import {
  tokenRequestSchema,
  type Action,
  type Config,
  type tokenRequestResultSchema,
} from '@spur-board/contracts';
import type { z } from 'zod';
import type { OperatorTokenStatus } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import type { Trx } from './board-utils.ts';
import { CommandError, type Mutation } from './commands.ts';
import { capPoints, clearItem } from './feed.ts';
import { requestIntegrationToken } from './integration-tokens.ts';
import {
  enqueueBoardFeedLine,
  enqueueTokenCard,
  feedText,
  tokenCardKey,
  type FeedSegment,
} from './outbox.ts';
import type { Query } from './queries.ts';
import {
  effectiveStatus,
  expireToken,
  findToken,
  journalToken,
  listTokens,
  parseTokenRequest,
  recordTokenUse,
  registerTokenRequest,
  TOKEN_KINDS,
  tokenTable,
  updateToken,
  type TokenRow,
} from './token-rows.ts';

/** Days an expired or denied request stays after its decision before the daily purge drops it. */
const TOKEN_REQUEST_RETENTION_DAYS = 7;
const DAY_MS = 86_400_000;
/**
 * Code-point caps that keep a legacy name or folder from overflowing a card, line or button. A
 * messenger may escape a point to five characters; a card of all-escaped points still fits 2900.
 */
const CARD_NAME = 64;
const CARD_FOLDER = 400;
const CARD_PROJECTS = 300;
const LIST_NAME = 64;
const LIST_FOLDER = 120;
const LIST_PROJECTS = 120;
const LABEL_NAME = 40;
/** Tokens in one token-list feed line that get a row and a Revoke button. */
const LIST_BUTTONS = 20;
/**
 * Escaped characters the rows and the `N more` line of a token list may take, each row counted
 * with its newline and quote marks; the feed key fills the rest of one 2900-character part.
 */
const LIST_TEXT = 2800;
/** Kept for the `N more` line. */
const LIST_MORE = 40;
/** The longest attention line; the doctor fix limit is the same. */
const ATTENTION_LINE_MAX = 300;

/** The Revoke button of `row`, on its card or in a list; its id names the approval item. */
function revokeAction(row: TokenRow, label: string): Action {
  return {
    id: `token:${String(row.item_id)}:revoke`,
    label,
    confirm: `Revoke ${row.kind} token ${capPoints(row.name, CARD_NAME)}? Calls with it fail at once.`,
  };
}

/** The card of token `row` approved at `approvedAt`, its name, folder and projects capped. */
function cardOf(row: TokenRow, approvedAt: string) {
  return {
    name: capPoints(row.name, CARD_NAME),
    folder: capPoints(row.folder, CARD_FOLDER),
    createdAt: row.requested_at,
    approvedAt,
    ...(row.kind === 'operator'
      ? {}
      : { kind: row.kind, projects: capPoints(row.projects.join(', '), CARD_PROJECTS) }),
  };
}

/** The length of `text` once a messenger escapes it: `&`, `<` and `>` take up to five characters. */
function escapedLength(text: string): number {
  return text.length + 4 * (text.match(/[&<>]/g)?.length ?? 0);
}

/**
 * Lapses the pending request whose approval item is `itemId` once it has expired at `at`. The
 * sender calls it before posting the approval line, so a late or failing sweep cannot post it.
 */
export async function expireTokenOfItem(trx: Trx, itemId: number, at: Date): Promise<void> {
  const row = await findToken(trx, 'item_id', itemId);
  if (row?.status === 'pending' && effectiveStatus(row, at) === 'expired')
    await expireToken(trx, row, at);
}

/** Register a hash and its approval item together. The raw file secret never reaches this app. */
export async function requestToken(
  store: Store,
  config: Config,
  body: unknown,
  at: Date,
): Promise<z.output<typeof tokenRequestResultSchema>> {
  // An own `kind` picks the integration body, so no body falls through to an operator request.
  if (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.hasOwn(body, 'kind')
  )
    return requestIntegrationToken(store, config, body, at);
  const input = parseTokenRequest(
    tokenRequestSchema,
    body,
    'Send a JSON object with only name, folder, host and hash; for an integration token, also send kind: integration and projects.',
  );
  return registerTokenRequest(store, config, { ...input, kind: 'operator' }, at);
}

/** Called within the inbound event's transaction, after the gateway user and space are checked. */
export async function decideTokenInTransaction(
  trx: Trx,
  itemId: number,
  decision: 'approve' | 'deny',
  at: Date,
): Promise<{ name: string; status: OperatorTokenStatus }> {
  const row = await findToken(trx, 'item_id', itemId);
  if (row === undefined) throw new CommandError('not_found', 'Token request was not found.');
  const status = effectiveStatus(row, at);
  if (status !== 'pending') {
    if (status === 'expired' && row.status === 'pending') await expireToken(trx, row, at);
    return { name: row.name, status };
  }
  if (decision === 'approve') {
    // A request whose item was closed is no longer offered: an Approve button the closing feed
    // edit never removed (Slack off at the time) lapses it instead of approving it.
    const item = await trx
      .selectFrom('operator_item')
      .select('cleared_at')
      .where('id', '=', row.item_id)
      .executeTakeFirstOrThrow();
    if (item.cleared_at !== null) {
      await expireToken(trx, row, at);
      return { name: row.name, status: 'expired' };
    }
  }
  const next = decision === 'approve' ? 'approved' : 'denied';
  await updateToken(trx, row, {
    status: next,
    decided_at: at.toISOString(),
    ...(next === 'approved' ? { approved_at: at.toISOString() } : {}),
  });
  await journalToken(trx, decision === 'approve' ? 'token_approved' : 'token_denied', row, at);
  // Only the operator can decide a token request; an approval turns the line into a card.
  await clearItem(
    trx,
    row.item_id,
    at,
    'operator',
    decision === 'approve'
      ? (item, lineId) =>
          enqueueTokenCard(trx, {
            itemId: item.id,
            parent: lineId,
            card: cardOf(row, at.toISOString()),
            actions: [revokeAction(row, 'Revoke')],
            at,
          })
      : undefined,
  );
  return { name: row.name, status: next };
}

/**
 * Lapse unreviewed requests even when no approval button is pressed, and integration tokens past
 * their expiry.
 */
export async function expirePendingTokens(store: Store, config: Config, at: Date): Promise<number> {
  const due = async (db: Trx) =>
    (await listTokens(db)).filter(
      (row) => row.status !== 'expired' && effectiveStatus(row, at) === 'expired',
    );
  if ((await due(store.db)).length === 0) return 0;
  return scanTransaction(store, config, async (trx) => {
    const rows = await due(trx);
    for (const row of rows) await expireToken(trx, row, at);
    return rows.length;
  });
}

/**
 * Deletes expired and denied requests decided more than the retention period before `at`; a row
 * exactly at the cutoff stays. Approved, revoked and pending rows and every approval item stay, and
 * so does an integration token that expired after its approval: its name stays taken.
 */
export async function purgeEndedTokenRequests(store: Store, at: Date): Promise<number> {
  const cutoff = new Date(at.getTime() - TOKEN_REQUEST_RETENTION_DAYS * DAY_MS).toISOString();
  return store.transaction(async (trx) => {
    let purged = 0;
    for (const kind of TOKEN_KINDS) {
      const deleted = await trx
        .deleteFrom(tokenTable(kind))
        .where('status', 'in', ['expired', 'denied'])
        .where('approved_at', 'is', null)
        .where('decided_at', '<', cutoff)
        .executeTakeFirst();
      purged += Number(deleted.numDeletedRows);
    }
    return purged;
  });
}

/**
 * Hash lookup uses the unique index and checks durable state on every call. It reads
 * `operator_token` only, so an integration token never authenticates as the operator. A failed
 * write of the last use goes to `onUseError` and never changes the result.
 */
export async function verifyOperatorToken(
  store: Store,
  token: string,
  at: Date,
  onUseError: (err: unknown) => void,
): Promise<{ name: string } | null> {
  const hash = createHash('sha256').update(token).digest('hex');
  const row = await store.db
    .selectFrom('operator_token')
    .select(['name', 'hash', 'status', 'last_used_at'])
    .where('hash', '=', hash)
    .executeTakeFirst();
  if (row?.status !== 'approved') return null;
  await recordTokenUse(store, 'operator', row, at, onUseError);
  return { name: row.name };
}

/** Read-only: an expired pending row is reported as expired but left for the sweep. */
export async function tokenStatusByHash(
  store: Store,
  hash: string,
  at: Date,
): Promise<OperatorTokenStatus | 'unknown'> {
  const row = await findToken(store.db, 'hash', hash);
  return row === undefined ? 'unknown' : effectiveStatus(row, at);
}

export function tokenListQuery(clock: { now(): number }): Query<'token.list'> {
  return {
    id: 'token.list',
    resolveTargets: () => Promise.resolve([]),
    async run(trx) {
      const rows = await listTokens(trx);
      const at = new Date(clock.now());
      return {
        tokens: rows.map((row) => ({
          name: row.name,
          ...(row.kind === 'operator'
            ? {}
            : {
                kind: row.kind,
                projects: row.projects,
                ...(row.valid_until === null ? {} : { validUntil: row.valid_until }),
              }),
          folder: row.folder,
          status: effectiveStatus(row, at),
          createdAt: row.requested_at,
          approvedAt: row.approved_at,
          lastUsedAt: row.last_used_at,
        })),
      };
    },
  };
}

/**
 * Posts one feed line listing the approved and unexpired pending tokens under `key`, so a replay
 * of the same command posts none. The first ones that fit 20 rows and the escaped text budget
 * get a row and a Revoke button; the rest are counted. Returns how many are active and writes
 * nothing for none.
 */
export async function postTokenList(trx: Trx, input: { key: string; at: Date }): Promise<number> {
  const rows = (await listTokens(trx))
    .map((row) => ({ row, status: effectiveStatus(row, input.at) }))
    .filter(({ status }) => status === 'approved' || status === 'pending');
  if (rows.length === 0) return 0;
  const lines: string[] = [];
  let used = LIST_MORE;
  for (const { row, status } of rows.slice(0, LIST_BUTTONS)) {
    const scope =
      row.kind === 'operator'
        ? ''
        : ` (integration: ${capPoints(row.projects.join(', '), LIST_PROJECTS)})`;
    const line = `${capPoints(row.name, LIST_NAME)}${scope} (${status}), ${capPoints(row.folder, LIST_FOLDER)}`;
    used += escapedLength(line) + 3;
    if (used > LIST_TEXT) break;
    lines.push(line);
  }
  const shown = rows.slice(0, lines.length);
  const hidden = rows.length - shown.length;
  // The hidden count's command is a code segment; every token name and folder stays text.
  const segments: FeedSegment[] | undefined =
    hidden > 0
      ? [
          { kind: 'text', text: [...lines, `${String(hidden)} more: `].join('\n') },
          { kind: 'code', text: 'board token list' },
        ]
      : undefined;
  await enqueueBoardFeedLine(trx, {
    dedupeKey: `feed.line:token-list:${input.key}`,
    itemKey: `token-list:${input.key}`,
    text: segments === undefined ? lines.join('\n') : feedText(segments),
    ...(segments === undefined ? {} : { segments }),
    title: 'Tokens',
    actions: shown.map(({ row }) => revokeAction(row, `Revoke ${capPoints(row.name, LABEL_NAME)}`)),
    at: input.at,
  });
  return rows.length;
}

export const tokenRevokeMutation: Mutation<'token.revoke'> = {
  id: 'token.revoke',
  resolveTargets: () => Promise.resolve([]),
  async run(trx, input, ctx) {
    const row = await findToken(trx, 'name', input.name);
    if (row === undefined) throw new CommandError('not_found', 'Token name was not found.');
    if (row.status !== 'revoked') {
      const at = new Date(ctx.at);
      await updateToken(trx, row, { status: 'revoked', decided_at: ctx.at });
      await journalToken(trx, 'token_revoked', row, at);
      await clearItem(trx, row.item_id, at, ctx.actor);
      const text = `token ${capPoints(row.name, CARD_NAME)} revoked`;
      // Each table numbers its own rows, so an integration key names the kind too: the outbox drops
      // a line whose key it already holds.
      const itemKey = `token-revoked:${row.kind === 'operator' ? '' : 'integration:'}${String(row.id)}`;
      await enqueueBoardFeedLine(trx, {
        dedupeKey: `feed.line:${itemKey}`,
        itemKey,
        text,
        title: text,
        at,
      });
      const card =
        row.approved_at !== null
          ? await trx
              .selectFrom('outbox')
              .select(['id', 'state'])
              .where('dedupe_key', '=', tokenCardKey(row.item_id))
              .executeTakeFirst()
          : undefined;
      // A dead card edit was never shown: the revoked card would die with it.
      if (card !== undefined && card.state !== 'dead' && row.approved_at !== null) {
        await enqueueTokenCard(trx, {
          itemId: row.item_id,
          parent: card.id,
          card: { ...cardOf(row, row.approved_at), revoked: { by: ctx.actor, at: ctx.at } },
          at,
        });
      }
    }
    return { name: row.name, status: 'revoked' };
  },
};

/** Approved tokens that need the operator's attention, by token name in creation order. */
export interface TokenAttention {
  /** On this host, the operator token's folder no longer holds its token file. */
  fileMissing: string[];
  /** Not used for `unusedAfterDays` days; a token in `fileMissing` is not repeated here. */
  unused: string[];
}

/**
 * Approved tokens unused for `unusedAfterDays` days (last use, else approval, else request time)
 * or, for an operator token, whose token file is gone. `probe` answers whether the token file is
 * present, or null when it cannot tell (another host, an unreadable folder); it runs after the
 * read, outside any transaction.
 */
export async function tokenAttention(
  store: Store,
  at: Date,
  unusedAfterDays: number,
  probe: (token: { folder: string; host: string }) => Promise<boolean | null>,
): Promise<TokenAttention> {
  const rows = (await listTokens(store.db)).filter(
    (row) => effectiveStatus(row, at) === 'approved',
  );
  const cutoff = new Date(at.getTime() - unusedAfterDays * DAY_MS).toISOString();
  const attention: TokenAttention = { fileMissing: [], unused: [] };
  for (const row of rows) {
    if (
      row.kind === 'operator' &&
      (await probe({ folder: row.folder, host: row.host })) === false
    ) {
      attention.fileMissing.push(row.name);
    } else if ((row.last_used_at ?? row.approved_at ?? row.requested_at) <= cutoff) {
      attention.unused.push(row.name);
    }
  }
  return attention;
}

/**
 * One line naming the tokens in `attention`, at most 300 characters, or null when none needs
 * attention. Shared by `board doctor` and the daily digest. A name enrollment would refuse today
 * is counted, never printed; trailing names that do not fit become "and N more".
 */
export function tokenAttentionLine(
  attention: TokenAttention,
  unusedAfterDays: number,
): string | null {
  const total = attention.fileMissing.length + attention.unused.length;
  if (total === 0) return null;
  const head = `${String(total)} ${total === 1 ? 'token needs' : 'tokens need'} attention (revoke any that nothing uses with \`board token revoke <name>\`)`;
  const printableNames = (names: string[]) =>
    names.filter((name) => tokenRequestSchema.shape.name.safeParse(name).success);
  const printable = [
    { label: 'no token file', names: printableNames(attention.fileMissing) },
    {
      label: `unused for ${String(unusedAfterDays)}+ days`,
      names: printableNames(attention.unused),
    },
  ];
  const named = printable.reduce((n, group) => n + group.names.length, 0);
  for (let shown = named; shown > 0; shown -= 1) {
    let left = shown;
    const parts: string[] = [];
    for (const { label, names } of printable) {
      const listed = names.slice(0, left);
      left -= listed.length;
      if (listed.length > 0) parts.push(`${label}: ${listed.join(', ')}`);
    }
    const more = total - shown;
    const line = `${head}: ${parts.join('; ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
    if (line.length <= ATTENTION_LINE_MAX) return line;
  }
  return `${head}: ${String(total)} not named`;
}
