import { createHash } from 'node:crypto';
import {
  integrationTokenRequestSchema,
  type Config,
  type tokenRequestResultSchema,
} from '@spur-board/contracts';
import type { z } from 'zod';
import type { Store } from '../store/store.ts';
import type { Trx } from './board-utils.ts';
import { CommandError } from './commands.ts';
import { TASKLESS_FEED_KEY } from './item-raise.ts';
import {
  approvalText,
  effectiveStatus,
  escapedLength,
  findToken,
  parseTokenRequest,
  recordTokenUse,
  registerTokenRequest,
} from './token-rows.ts';

// What only an integration token does: a request that names projects, the check of its bearer, and
// the scope each query reads in its own transaction.

const HINTS = {
  kind: 'Fix `kind`: send integration, or leave kind out for an operator token request.',
  projects: "Fix `projects`: send one or more distinct project ids from this Board's config.yaml.",
  validUntil: 'Fix `validUntil`: send an ISO 8601 time with an offset, later than now.',
  length:
    'Request a token for fewer projects, or use a shorter folder path: the approval text must fit in one message.',
};
/** The length of a stored time; a year past 9999 is longer and would not sort as text. */
const STORED_TIME_LENGTH = 24;
/**
 * Escaped characters one message holds. A messenger splits a longer text and keeps the buttons on
 * its first part, away from the rest of the projects, the request hash or the expiry.
 */
const MESSAGE_TEXT = 2900;
/** What stands before the approval text in its feed line: the key, then the text as a quote. */
const LINE_HEAD = `${TASKLESS_FEED_KEY}\n\n> `;

/** The one refusal of an integration credential: it never says why. */
export function integrationRefused(): CommandError {
  return new CommandError('forbidden', 'An accepted integration token is required.');
}

/** Registers a request for a read-only token of the listed projects; the body has a `kind`. */
export async function requestIntegrationToken(
  store: Store,
  config: Config,
  body: unknown,
  at: Date,
): Promise<z.output<typeof tokenRequestResultSchema>> {
  const { validUntil: until, ...request } = parseTokenRequest(
    integrationTokenRequestSchema,
    body,
    'Send a JSON object with kind integration, name, folder, host, hash, projects and optional validUntil.',
    HINTS,
  );
  const configured = new Set(config.projects.map((project) => project.id));
  if (!request.projects.every((project) => configured.has(project)))
    throw new CommandError('usage', HINTS.projects);
  const validUntil = until === undefined ? null : new Date(until).toISOString();
  if (
    validUntil !== null &&
    (validUntil.length !== STORED_TIME_LENGTH || validUntil <= at.toISOString())
  )
    throw new CommandError('usage', HINTS.validUntil);
  const checked = { ...request, validUntil };
  const text = approvalText(checked, at, config.digest.tz);
  if (LINE_HEAD.length + escapedLength(text) > MESSAGE_TEXT)
    throw new CommandError('usage', HINTS.length);
  return registerTokenRequest(store, config, checked, at);
}

/**
 * The integration token of `token` when it is accepted at `at`, else null. It reads
 * `integration_token` only and checks the stored state on every call; its use is recorded as an
 * operator token's is.
 */
export async function verifyIntegrationToken(
  store: Store,
  token: string,
  at: Date,
  onUseError: (err: unknown) => void,
): Promise<{ name: string } | null> {
  const hash = createHash('sha256').update(token).digest('hex');
  const row = await store.db
    .selectFrom('integration_token')
    .select(['name', 'hash', 'status', 'expires_at', 'valid_until', 'last_used_at'])
    .where('hash', '=', hash)
    .executeTakeFirst();
  if (row === undefined || effectiveStatus(row, at) !== 'approved') return null;
  await recordTokenUse(store, 'integration', row, at, onUseError);
  return { name: row.name };
}

/**
 * The projects integration token `name` reads at `at`: its listed ones that are still configured.
 * Read it in the transaction of every operation and never keep it, so a revocation or an expiry
 * refuses the next one.
 */
export async function integrationScope(
  trx: Trx,
  name: string,
  config: Config,
  at: Date,
): Promise<ReadonlySet<string>> {
  const row = await findToken(trx, 'name', name);
  if (row?.kind !== 'integration' || effectiveStatus(row, at) !== 'approved')
    throw integrationRefused();
  const listed = new Set(row.projects);
  return new Set(config.projects.map((project) => project.id).filter((id) => listed.has(id)));
}
