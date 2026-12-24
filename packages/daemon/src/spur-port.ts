import {
  apiBaseUrl,
  fetchWithinBase,
  sessionSource,
  sessionSourceHeaders,
  sessionSourceRedirectScope,
  sessionSourceLabel,
  type Config,
  type RedirectScope,
} from '@spur-board/contracts';
import { SessionSourceAuthError, SpurRejectedError, type SpurPort } from '@spur-board/core';
import { z } from 'zod';

const SEND_TIMEOUT_MS = 8_000;
const ERROR_TEXT_LIMIT = 200;
/** 4xx statuses Spur may answer for a passing state; every other 4xx ends the ring. */
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);
const spurErrorWire = z.object({ error: z.string() });

/**
 * The request Spur's own `spur send` makes; the doctor probe sends the same one. `headers` are a
 * session provider's (`Authorization`, `Idempotency-Key`); its requests go through
 * the source's redirect scope, so they never reach another provider.
 */
export function spurSendRequest(
  baseUrl: string,
  session: string,
  text: string,
  headers: Readonly<Record<string, string>> = {},
): { url: URL; init: RequestInit } {
  return {
    url: new URL(`sessions/${encodeURIComponent(session)}/send`, apiBaseUrl(baseUrl)),
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ message: text }),
    },
  };
}

/**
 * `text` with the token of the `Authorization` header in `headers` replaced, so an echoed token
 * stays out; the other header values, such as the board's release, are not secret.
 */
function scrub(text: string, headers: Readonly<Record<string, string>>): string {
  const secret = (headers['Authorization'] ?? '').replace(/^Bearer /, '');
  return secret.length > 0 ? text.replaceAll(secret, '[Redacted]') : text;
}

/**
 * The `error` string of a Spur error body, passed through `clean` and then cut to a bounded
 * length, so a secret that straddles the cut is still removed; null when unreadable.
 */
export async function spurErrorText(
  response: Response,
  clean: (text: string) => string = (text) => text,
): Promise<string | null> {
  try {
    const parsed = spurErrorWire.safeParse(await response.json());
    return parsed.success ? clean(parsed.data.error).slice(0, ERROR_TEXT_LIMIT) : null;
  } catch {
    return null;
  }
}

/**
 * Send a doorbell through the Spur HTTP API at `baseUrl`; runs no executable, so PATH does not
 * matter. `createSessionSendPort` picks the address per session source.
 */
export function createSpurPort(options: {
  baseUrl: string;
  timeoutMs?: number;
  /** Replaces the global `fetch`; the stand passes its in-process fake here. */
  fetch?: typeof fetch;
  /** How error texts name the session source; `Spur` when omitted. */
  label?: string;
  /** A session provider's `Authorization`, sent on every send; none for Spur. */
  headers?: Readonly<Record<string, string>>;
  /** Send `Idempotency-Key` with the outbox key; a session provider's, never Spur's. */
  idempotency?: boolean;
  /** A 401 or 403 throws `SessionSourceAuthError`, retried with no time limit; never Spur's. */
  retryAuth?: boolean;
  /** A token source's redirect scope (`fetchWithinBase`); without it redirects follow as fetch's. */
  redirectScope?: RedirectScope | undefined;
}): { send(session: string, text: string, key?: string): Promise<void> } {
  const label = options.label ?? 'Spur';
  const auth = options.headers ?? {};
  return {
    async send(session, text, key) {
      const headers =
        options.idempotency === true && key !== undefined
          ? { ...auth, 'Idempotency-Key': key }
          : auth;
      const { url, init } = spurSendRequest(options.baseUrl, session, text, headers);
      let response: Response;
      const fetcher = options.fetch ?? fetch;
      const timed = { ...init, signal: AbortSignal.timeout(options.timeoutMs ?? SEND_TIMEOUT_MS) };
      try {
        response = await (options.redirectScope === undefined
          ? fetcher(url, timed)
          : fetchWithinBase(fetcher, options.redirectScope, url, timed));
      } catch (cause) {
        if (cause instanceof Error && cause.name === 'TimeoutError')
          throw new Error(`${label} send timed out`, { cause });
        if (cause instanceof Error && cause.message.startsWith('Session provider redirect'))
          throw new Error(`${label} send failed: ${cause.message}`, { cause });
        throw new Error(`${label} API unreachable`, { cause });
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const error = await spurErrorText(response, (text) => scrub(text, auth));
      const { status } = response;
      const message = `${label} send failed with HTTP ${String(status)}${error === null ? '' : `: ${error}`}`;
      if (options.retryAuth === true && (status === 401 || status === 403)) {
        throw new SessionSourceAuthError(message);
      }
      if (status >= 400 && status < 500 && !RETRYABLE_4XX.has(status)) {
        throw new SpurRejectedError(message);
      }
      throw new Error(message);
    },
  };
}

/**
 * Send a doorbell to the API of the session's own session source (`createSpurPort`); a source
 * the config does not name fails the send with a plain error, so the sender retries it. A
 * session provider gets its own token from `secrets` and `Idempotency-Key: <board id>:<outbox
 * key>`, unique per Board and message, and `x-board-version: <productVersion>`; without a usable
 * token nothing is sent and the send throws `SessionSourceAuthError`.
 */
export function createSessionSendPort(
  config: Pick<Config, 'adapters'>,
  secrets: Readonly<Record<string, string>> = {},
  options: {
    timeoutMs?: number;
    fetch?: typeof fetch;
    /** This Board's id (`readBoardId`); it prefixes a provider's key, and Spur sends never ask. */
    boardId?: () => Promise<string>;
    /** The board's release, sent to a session provider in `x-board-version`. */
    productVersion?: string;
  } = {},
): SpurPort {
  const { boardId, productVersion, ...portOptions } = options;
  return {
    send(session, text, source, key) {
      const target = sessionSource(config, source);
      if (target === undefined)
        return Promise.reject(new Error(`Unknown session source ${source}`));
      const label = sessionSourceLabel(target.id);
      const headers = sessionSourceHeaders(config, target.id, secrets, productVersion);
      if (!headers.ok)
        return Promise.reject(
          new SessionSourceAuthError(`${label} send not made: ${headers.error}`),
        );
      const provider = target.name !== undefined;
      // Only a token can be fixed: with auth none a 401 or 403 is the provider's final refusal.
      const tokened =
        provider &&
        config.adapters.sessionSources.find((entry) => entry.name === target.name)?.auth !== 'none';
      const send = (sent: string) =>
        createSpurPort({
          ...portOptions,
          baseUrl: target.baseUrl,
          label,
          headers: headers.value,
          idempotency: provider,
          retryAuth: tokened,
          redirectScope: sessionSourceRedirectScope(config, target.id),
        }).send(session, text, sent);
      if (!provider || boardId === undefined) return send(key);
      return boardId().then((id) => send(`${id}:${key}`));
    },
  };
}
