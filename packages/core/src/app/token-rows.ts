import {
  RESERVED_PROJECT,
  TOKEN_REQUEST_LIMITS,
  formatInstant,
  requestHashOf,
  type Config,
  type EventKind,
  type tokenRequestResultSchema,
} from '@spur-board/contracts';
import { z } from 'zod';
import { parseJson, toJson } from '../store/json.ts';
import type { OperatorTokenStatus, Row, RowUpdate } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { emit, type Trx } from './board-utils.ts';
import { CommandError } from './commands.ts';
import { clearItem, raiseItem } from './feed.ts';
import { scanTransaction } from './secrets.ts';

// The rows of both token tables as the shared token flow reads and writes them: request, approval,
// expiry, list and revoke. What only one kind does is in `tokens.ts` and `integration-tokens.ts`.

const REQUEST_LIFETIME_MS = 15 * 60 * 1000;
/** Pending requests of both kinds together. */
const MAX_PENDING_REQUESTS = 10;
/** An approved token's last use is written at most once per token per this interval. */
const TOKEN_USE_INTERVAL_MS = 5 * 60_000;

const projectsSchema = z.array(z.string().min(1)).min(1);

type TokenKind = 'operator' | 'integration';

/** A row of either token table, with its kind. */
export type TokenRow = Row<'operator_token'> &
  ({ kind: 'operator' } | { kind: 'integration'; projects: string[]; valid_until: string | null });

/**
 * The table of a token kind, typed as the operator table: the integration table has every column of
 * it, so one statement on the shared columns serves both.
 */
export function tokenTable(kind: TokenKind): 'operator_token' {
  return (kind === 'integration' ? 'integration_token' : 'operator_token') as 'operator_token';
}

export const TOKEN_KINDS = ['operator', 'integration'] as const satisfies readonly TokenKind[];

/**
 * The status that counts at `at`, before any sweep: a pending request lapses at `expires_at`, an
 * approved integration token at `valid_until`.
 */
export function effectiveStatus(
  row: Pick<Row<'operator_token'>, 'status' | 'expires_at'> & { valid_until?: string | null },
  at: Date,
): OperatorTokenStatus {
  const now = at.toISOString();
  if (row.status === 'pending' && row.expires_at <= now) return 'expired';
  if (row.status === 'approved' && row.valid_until != null && row.valid_until <= now)
    return 'expired';
  return row.status;
}

/** Rows of both tables, operator tokens first, each by id; `match` limits them to one value. */
async function readTokens(
  db: Trx,
  match?: { column: 'name' | 'hash'; value: string } | { column: 'item_id'; value: number },
): Promise<TokenRow[]> {
  const operator = await db
    .selectFrom('operator_token')
    .selectAll()
    .$if(match !== undefined, (query) => query.where(match?.column ?? 'id', '=', match?.value ?? 0))
    .orderBy('id')
    .execute();
  const integration = await db
    .selectFrom('integration_token')
    .selectAll()
    .$if(match !== undefined, (query) => query.where(match?.column ?? 'id', '=', match?.value ?? 0))
    .orderBy('id')
    .execute();
  return [
    ...operator.map((row) => ({ ...row, kind: 'operator' as const })),
    ...integration.map((row) => ({
      ...row,
      kind: 'integration' as const,
      projects: parseJson(projectsSchema, row.projects),
    })),
  ];
}

/** Every token of both kinds in creation order. */
export async function listTokens(db: Trx): Promise<TokenRow[]> {
  return (await readTokens(db)).sort((left, right) =>
    left.requested_at === right.requested_at ? 0 : left.requested_at < right.requested_at ? -1 : 1,
  );
}

/** The token with this name, hash or approval item; each has at most one. */
export async function findToken(
  db: Trx,
  column: 'name' | 'hash' | 'item_id',
  value: string | number,
): Promise<TokenRow | undefined> {
  const [row] = await readTokens(
    db,
    column === 'item_id' ? { column, value: Number(value) } : { column, value: String(value) },
  );
  return row;
}

export async function updateToken(
  trx: Trx,
  row: TokenRow,
  set: RowUpdate<'operator_token'>,
): Promise<void> {
  await trx.updateTable(tokenTable(row.kind)).set(set).where('id', '=', row.id).execute();
}

export async function journalToken(
  trx: Trx,
  kind: Extract<
    EventKind,
    'token_requested' | 'token_approved' | 'token_denied' | 'token_expired' | 'token_revoked'
  >,
  token: { name: string } & (
    { kind: 'operator' } | { kind: 'integration'; projects: readonly string[] }
  ),
  at: Date,
): Promise<void> {
  await emit(
    trx,
    kind,
    RESERVED_PROJECT,
    null,
    at.toISOString(),
    token.kind === 'operator'
      ? { name: token.name }
      : { name: token.name, kind: token.kind, projects: [...token.projects] },
    kind === 'token_approved' || kind === 'token_denied' || kind === 'token_revoked'
      ? 'operator'
      : 'system',
  );
}

/** Lapse one pending request or past-expiry token: journal it once and clear its approval item. */
export async function expireToken(trx: Trx, row: TokenRow, at: Date): Promise<void> {
  await updateToken(trx, row, { status: 'expired', decided_at: at.toISOString() });
  await journalToken(trx, 'token_expired', row, at);
  await clearItem(trx, row.item_id, at);
}

/** Fixed per-field text: the hint never echoes the value or an unknown key. */
const REQUEST_FIELD_HINTS: Record<string, string> = {
  name: `Fix \`name\`: use 1-${String(TOKEN_REQUEST_LIMITS.name)} characters, each a letter, digit, ".", "_" or "-".`,
  folder: `Fix \`folder\`: use 1-${String(TOKEN_REQUEST_LIMITS.folder)} characters, not only spaces, with no control or format characters.`,
  host: `Fix \`host\`: use 1-${String(TOKEN_REQUEST_LIMITS.host)} characters with no control or format characters.`,
  hash: 'Fix `hash`: send the 64-character lowercase hex SHA-256 of the token.',
};

/** Parses a request body; a refusal names the first bad field, or says what to send. */
export function parseTokenRequest<S extends z.ZodType>(
  schema: S,
  body: unknown,
  fallback: string,
  hints: Record<string, string> = {},
): z.output<S> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path[0];
  throw new CommandError(
    'usage',
    (typeof field === 'string' ? (REQUEST_FIELD_HINTS[field] ?? hints[field]) : undefined) ??
      fallback,
  );
}

/** The length of `text` once a messenger escapes it: `&`, `<` and `>` take up to five characters. */
export function escapedLength(text: string): number {
  return text.length + 4 * (text.match(/[&<>]/g)?.length ?? 0);
}

type TokenRequest = { name: string; folder: string; host: string; hash: string } & (
  { kind: 'operator' } | { kind: 'integration'; projects: string[]; validUntil: string | null }
);

/** The approval line of a request. */
export function approvalText(request: TokenRequest, at: Date, tz: string): string {
  const what =
    request.kind === 'operator'
      ? `operator token ${request.name}`
      : `read-only integration token ${request.name} for projects ${request.projects.join(', ')}`;
  const until =
    request.kind === 'operator' || request.validUntil === null
      ? ''
      : `, valid until ${formatInstant(request.validUntil, tz)}`;
  return `Approve ${what} (request ${requestHashOf(request.hash)}) for ${request.folder} on ${request.host}${until}, requested ${formatInstant(at, tz)}?`;
}

/**
 * Registers a checked request and its approval item together. A name and a hash each live in at most
 * one table, so no secret is both kinds of token; a name that ever held a credential stays taken.
 */
export async function registerTokenRequest(
  store: Store,
  config: Config,
  request: TokenRequest,
  at: Date,
): Promise<z.output<typeof tokenRequestResultSchema>> {
  const { kind, name } = request;
  const lapse = new Date(at.getTime() + REQUEST_LIFETIME_MS).toISOString();
  // A token must not be approved after it stopped being valid.
  const expiresAt =
    kind === 'integration' && request.validUntil !== null && request.validUntil < lapse
      ? request.validUntil
      : lapse;
  return scanTransaction(store, config, async (trx) => {
    const existing = await findToken(trx, 'name', name);
    // A request that ended without approval never held a credential, so its name is free again.
    const status = existing === undefined ? undefined : effectiveStatus(existing, at);
    if (
      existing !== undefined &&
      ((status !== 'expired' && status !== 'denied') || existing.approved_at !== null)
    ) {
      throw new CommandError(
        'usage',
        `Token name ${name} is taken; choose another name (see \`board token list\`).`,
      );
    }
    // Only the ended request this one replaces may hold the same hash.
    const holder = await findToken(trx, 'hash', request.hash);
    if (holder !== undefined && holder.name !== name) {
      throw new CommandError(
        'usage',
        'Fix `hash`: another token already uses it; send the hash of a new secret.',
      );
    }
    const pending = (await readTokens(trx)).filter((row) => effectiveStatus(row, at) === 'pending');
    if (pending.length >= MAX_PENDING_REQUESTS) {
      throw new CommandError('usage', 'Too many token requests are awaiting approval.');
    }
    // Lapse an unswept request first so its old approval button cannot approve the new hash.
    if (existing?.status === 'pending') await expireToken(trx, existing, at);
    const item = await raiseItem(trx, {
      itemKey: `token:${name}`,
      kind: 'token_request',
      text: approvalText(request, at, config.digest.tz),
      url: '',
      taskId: null,
      blockId: null,
      at,
    });
    const values = {
      hash: request.hash,
      folder: request.folder,
      host: request.host,
      status: 'pending' as const,
      requested_at: at.toISOString(),
      expires_at: expiresAt,
      decided_at: null,
      item_id: item.id,
      ...(kind === 'operator'
        ? {}
        : {
            projects: toJson(projectsSchema, request.projects),
            valid_until: request.validUntil,
          }),
    };
    if (existing?.kind === kind) {
      await trx.updateTable(tokenTable(kind)).set(values).where('id', '=', existing.id).execute();
    } else {
      if (existing !== undefined)
        await trx.deleteFrom(tokenTable(existing.kind)).where('id', '=', existing.id).execute();
      await trx
        .insertInto(tokenTable(kind))
        .values({ name, ...values })
        .execute();
    }
    await journalToken(trx, 'token_requested', request, at);
    return { name, status: 'pending', expiresAt };
  });
}

/**
 * Records the use at `at` of the approved token `hash` when its last recorded use is older than
 * `TOKEN_USE_INTERVAL_MS`. A failed write goes to `onUseError`, so it never refuses the call.
 */
export async function recordTokenUse(
  store: Store,
  kind: TokenKind,
  token: { hash: string; last_used_at: string | null },
  at: Date,
  onUseError: (err: unknown) => void,
): Promise<void> {
  const staleBy = new Date(at.getTime() - TOKEN_USE_INTERVAL_MS).toISOString();
  if (token.last_used_at !== null && token.last_used_at > staleBy) return;
  try {
    // The guard repeats the staleness test under the write lock, so concurrent calls write once.
    await store.transaction((trx) =>
      trx
        .updateTable(tokenTable(kind))
        .set({ last_used_at: at.toISOString() })
        .where('hash', '=', token.hash)
        .where('status', '=', 'approved')
        .where((eb) => eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<=', staleBy)]))
        .execute(),
    );
  } catch (err) {
    onUseError(err);
  }
}
