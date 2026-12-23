import { apiBaseUrl, sessionSource, sessionSourceLabel, type Config } from '@spur-board/contracts';
import { SpurRejectedError, type SpurPort } from '@spur-board/core';
import { z } from 'zod';

const SEND_TIMEOUT_MS = 8_000;
const ERROR_TEXT_LIMIT = 200;
/** 4xx statuses Spur may answer for a passing state; every other 4xx ends the ring. */
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);
const spurErrorWire = z.object({ error: z.string() });

/** The request Spur's own `spur send` makes; the doctor probe sends the same one. */
export function spurSendRequest(
  baseUrl: string,
  session: string,
  text: string,
): { url: URL; init: RequestInit } {
  return {
    url: new URL(`sessions/${encodeURIComponent(session)}/send`, apiBaseUrl(baseUrl)),
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
    },
  };
}

/** The `error` string of a Spur error body, cut to a bounded length; null when unreadable. */
export async function spurErrorText(response: Response): Promise<string | null> {
  try {
    const parsed = spurErrorWire.safeParse(await response.json());
    return parsed.success ? parsed.data.error.slice(0, ERROR_TEXT_LIMIT) : null;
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
}): { send(session: string, text: string): Promise<void> } {
  const label = options.label ?? 'Spur';
  return {
    async send(session, text) {
      const { url, init } = spurSendRequest(options.baseUrl, session, text);
      let response: Response;
      try {
        response = await (options.fetch ?? fetch)(url, {
          ...init,
          signal: AbortSignal.timeout(options.timeoutMs ?? SEND_TIMEOUT_MS),
        });
      } catch (cause) {
        if (cause instanceof Error && cause.name === 'TimeoutError')
          throw new Error(`${label} send timed out`, { cause });
        throw new Error(`${label} API unreachable`, { cause });
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const error = await spurErrorText(response);
      const { status } = response;
      const message = `${label} send failed with HTTP ${String(status)}${error === null ? '' : `: ${error}`}`;
      if (status >= 400 && status < 500 && !RETRYABLE_4XX.has(status)) {
        throw new SpurRejectedError(message);
      }
      throw new Error(message);
    },
  };
}

/**
 * Send a doorbell to the API of the session's own session source (`createSpurPort`); a source
 * the config does not name fails the send with a plain error, so the sender retries it.
 */
export function createSessionSendPort(
  config: Pick<Config, 'adapters'>,
  options: { timeoutMs?: number; fetch?: typeof fetch } = {},
): SpurPort {
  return {
    send(session, text, source) {
      const target = sessionSource(config, source);
      if (target === undefined)
        return Promise.reject(new Error(`Unknown session source ${source}`));
      return createSpurPort({
        ...options,
        baseUrl: target.baseUrl,
        label: sessionSourceLabel(target.id),
      }).send(session, text);
    },
  };
}
