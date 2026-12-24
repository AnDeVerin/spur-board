import {
  DOCTOR_FIX_MAX,
  SESSION_PROVIDER_CONTRACT,
  apiBaseUrl,
  fetchWithinBase,
  plainHttpAllowed,
  sessionSourceHeaders,
  sessionSourceRedirectScope,
  sessionSources,
  type DoctorCheck as Check,
  type SessionSource,
} from '@spur-board/contracts';
import type { Store } from '@spur-board/core';
import { z } from 'zod';
import type { ModuleContext } from './lifecycle.ts';
import { spurErrorText, spurSendRequest } from './spur-port.ts';

/** The session id the send probe asks for, after the source's prefix: no session has it. */
const PROBE_SESSION = 'spur-board-doctor-probe';
/** A `contract` value the doctor may quote in a fix; anything else is unreadable. */
const QUOTABLE = /^[A-Za-z0-9._/-]{1,64}$/;
const infoWire = z.object({ contract: z.unknown() });

/** What one provider's probes found; `null` for a source the doctor did not call. */
interface ProviderFinding {
  name: string;
  /** Why the token is not usable or was refused; null when it works or is not needed. */
  token: string | null;
  reachable: boolean | null;
  /** Why `GET info` did not name the supported contract; null when it did. */
  contract: string | null;
  sendOk: boolean | null;
}

/**
 * The `provider.*` checks of `board doctor` for `adapters.sessionSources`, none without one.
 * Each probe carries the source's own headers, under its own `deadlineMs`; a failing check is a
 * warning that names the failing sources. No token reaches a fix.
 */
export async function providerChecks(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
): Promise<Check[]> {
  const providers = sessionSources(ctx.config).filter((source) => source.name !== undefined);
  if (providers.length === 0) return [];
  const findings = await Promise.all(
    providers.map((source) => probeProvider(ctx, fetcher, deadlineMs, source)),
  );
  const unchecked = (finding: ProviderFinding) =>
    finding.reachable === null ? `${finding.name} (not checked without its token)` : null;
  const checks = [
    namedCheck(
      'provider.api',
      findings.map((f) => unchecked(f) ?? (f.reachable === true ? null : f.name)),
      'Start the session provider or correct its adapters.sessionSources[].baseUrl, then rerun board doctor: ',
    ),
    namedCheck(
      'provider.token',
      findings.map((f) => (f.token === null ? null : `${f.name} (${f.token})`)),
      'Set SESSION_SOURCE_TOKEN_<NAME> in secrets.env (the source name in upper case with - as _, at least 32 characters) to the token the provider accepts, then restart the board: ',
    ),
    namedCheck(
      'provider.contract',
      findings.map((f) => unchecked(f) ?? (f.contract === null ? null : `${f.name} ${f.contract}`)),
      `Update the session provider to answer GET info with contract "${SESSION_PROVIDER_CONTRACT}": `,
    ),
    namedCheck(
      'provider.send',
      findings.map((f) => unchecked(f) ?? (f.sendOk === true ? null : f.name)),
      'The session provider did not answer the send probe with 404 Session not found; update it to the session provider contract: ',
    ),
  ];
  const plain = providers.filter((source) => !plainHttpAllowed(new URL(source.baseUrl)));
  if (plain.length > 0) {
    checks.push(
      fitted(
        'provider.plain_http',
        plain.map((source) => source.name ?? source.id),
        'allowPlainHttp sends the token in clear text over plain HTTP to another host; use https: unless the network is trusted: ',
      ),
    );
  }
  return checks;
}

async function probeProvider(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  source: SessionSource,
): Promise<ProviderFinding> {
  const name = source.name ?? source.id;
  const headers = sessionSourceHeaders(ctx.config, source.id, ctx.secrets);
  if (!headers.ok) {
    return { name, token: headers.error, reachable: null, contract: null, sendOk: null };
  }
  const auth = headers.value;
  const secret = auth['Authorization']?.replace(/^Bearer /, '');
  const base = apiBaseUrl(source.baseUrl);
  // A token source's probes follow redirects only inside its scope; auth none's as fetch does.
  const guarded: RequestInit = { headers: auth };
  const scope = sessionSourceRedirectScope(ctx.config, source.id);
  const send = (url: URL, init: RequestInit) =>
    scope === undefined ? fetcher(url, init) : fetchWithinBase(fetcher, scope, url, init);
  const probe = spurSendRequest(
    source.baseUrl,
    `${source.idPrefix ?? ''}${PROBE_SESSION}`,
    'spur-board doctor probe',
    { ...auth, 'Idempotency-Key': PROBE_SESSION },
  );
  const [list, contract, sendOk] = await Promise.all([
    call(ctx, deadlineMs, 'doctor.provider.api', async (signal) => {
      const response = await send(new URL('sessions', base), {
        ...guarded,
        signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return response.status;
    }),
    call(ctx, deadlineMs, 'doctor.provider.contract', async (signal) => {
      const response = await send(new URL('info', base), {
        ...guarded,
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return 'did not answer GET info';
      }
      const parsed = infoWire.safeParse(await response.json());
      const value = parsed.success ? parsed.data.contract : undefined;
      if (value === SESSION_PROVIDER_CONTRACT) return null;
      if (value === undefined) return 'answers GET info without a contract';
      const quotable =
        typeof value === 'string' &&
        QUOTABLE.test(value) &&
        (secret === undefined || !value.includes(secret));
      return quotable
        ? `answers contract ${JSON.stringify(value)}`
        : 'answers an unreadable contract value';
    }),
    call(ctx, deadlineMs, 'doctor.provider.send', async (signal) => {
      const response = await send(probe.url, { ...probe.init, signal });
      if (response.status !== 404) {
        await response.body?.cancel().catch(() => undefined);
        return false;
      }
      return (await spurErrorText(response))?.startsWith('Session not found') ?? false;
    }),
  ]);
  const refused = list === 401 || list === 403;
  return {
    name,
    token: refused ? 'token refused' : null,
    reachable: list !== undefined && (refused || (list >= 200 && list < 300)),
    contract: contract === undefined ? 'did not answer GET info' : contract,
    sendOk: sendOk === true,
  };
}

/** Runs one probe under `deadlineMs`, body read included; a failure or timeout is `undefined`. */
async function call<T>(
  ctx: ModuleContext<Store>,
  deadlineMs: number,
  name: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const signal = AbortSignal.timeout(deadlineMs);
  try {
    return await ctx.logCall(name, async () => {
      try {
        return await run(signal);
      } catch {
        // No vendor text, URL or header reaches the log.
        throw new Error(`${name} failed`);
      }
    });
  } catch {
    return undefined;
  }
}

/** A pass, or a warning naming every source whose entry is not null. */
function namedCheck(id: string, entries: (string | null)[], lead: string): Check {
  const failing = entries.filter((entry): entry is string => entry !== null);
  if (failing.length === 0) return { id, status: 'pass', blocking: false, fix: null };
  return fitted(id, failing, lead);
}

/** A warning `lead` + the names, as many as fit in `DOCTOR_FIX_MAX`, then "and N more". */
function fitted(id: string, names: readonly string[], lead: string): Check {
  for (let kept = names.length; kept >= 0; kept--) {
    const more = names.length - kept;
    const listed = names.slice(0, kept).join(', ');
    const tail = more === 0 ? '.' : `${kept > 0 ? ', ' : ''}and ${String(more)} more.`;
    const fix = `${lead}${listed}${tail}`;
    if (fix.length <= DOCTOR_FIX_MAX) return { id, status: 'warning', blocking: false, fix };
  }
  return { id, status: 'warning', blocking: false, fix: lead.slice(0, DOCTOR_FIX_MAX) };
}
