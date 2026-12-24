import {
  DOCTOR_FIX_MAX,
  SESSION_PROVIDER_CONTRACT,
  apiBaseUrl,
  fetchWithinBase,
  plainHttpAllowed,
  sessionSourceHeaders,
  sessionSourceRedirectScope,
  sessionSourceTokenKey,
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
  /** Why the token is not usable, or the key the provider refused; null when it works. */
  token: { refused: boolean; entry: string } | null;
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
    tokenCheck(findings),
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
    const token = { refused: false, entry: headers.error };
    return { name, token, reachable: null, contract: null, sendOk: null };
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
    token: refused ? { refused, entry: sessionSourceTokenKey(name) } : null,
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

/**
 * `provider.token`: sources the provider refused and sources without a usable key, each under its
 * own lead. Both name the key, never its value.
 */
function tokenCheck(findings: readonly ProviderFinding[]): Check {
  const group = (refused: boolean, lead: string, short: string): FixGroup => ({
    lead,
    short,
    names: findings.flatMap(({ name, token }) =>
      token?.refused === refused ? [`${name} (${token.entry})`] : [],
    ),
    first: findings.findIndex(({ token }) => token?.refused === refused),
  });
  const groups = [
    group(true, TOKEN_REFUSED_LEAD, TOKEN_REFUSED_SHORT),
    group(false, TOKEN_MISSING_LEAD, TOKEN_MISSING_SHORT),
  ].filter(({ names }) => names.length > 0);
  if (groups.length === 0) {
    return { id: 'provider.token', status: 'pass', blocking: false, fix: null };
  }
  return fittedGroups('provider.token', groups);
}

const TOKEN_REFUSED_LEAD =
  "The provider refused the token: make the key's value match the provider's token, then restart the board: ";
const TOKEN_MISSING_LEAD =
  'Fix secrets.env, then restart the board. Set the key, 32+ characters, no whitespace: ';
/** The leads when the full ones leave no room; each missing-key entry already says why. */
const TOKEN_REFUSED_SHORT = "Token refused; make the key's value match the provider's token: ";
const TOKEN_MISSING_SHORT = 'Fix secrets.env, then restart the board: ';

/** A warning `lead` + the names, as many as fit in `DOCTOR_FIX_MAX`, then "and N more". */
function fitted(id: string, names: readonly string[], lead: string): Check {
  return fittedGroups(id, [{ lead, names }]);
}

interface FixGroup {
  lead: string;
  /** The lead to use when the full leads do not fit; `lead` without one. */
  short?: string;
  names: readonly string[];
  /** Where the group's first source is in config order; the later group gives up its last name. */
  first?: number;
}

/**
 * A warning of each group's lead + its names, the groups joined by a space, within
 * `DOCTOR_FIX_MAX`. It tries the full leads, then the short ones; then, with the short leads,
 * the group listing the most names, the later one on a tie, drops its last name for "and N more":
 * first while some group lists more than one name, so each group keeps a name while it can.
 * Then the group whose first source comes later in config order gives up its last name first.
 */
function fittedGroups(id: string, groups: readonly FixGroup[]): Check {
  const render = (short: boolean, kept: readonly number[]) =>
    groups
      .map(({ lead, short: brief, names }, at) => {
        const shown = kept[at] ?? 0;
        const more = names.length - shown;
        const listed = names.slice(0, shown).join(', ');
        const tail = more === 0 ? '.' : `${shown > 0 ? ', ' : ''}and ${String(more)} more.`;
        return `${short ? (brief ?? lead) : lead}${listed}${tail}`;
      })
      .join(' ');
  const warning = (fix: string): Check => ({ id, status: 'warning', blocking: false, fix });
  const kept = groups.map(({ names }) => names.length);
  const full = render(false, kept);
  if (full.length <= DOCTOR_FIX_MAX) return warning(full);
  for (const floor of [1, 0]) {
    for (;;) {
      const fix = render(true, kept);
      if (fix.length <= DOCTOR_FIX_MAX) return warning(fix);
      const most = Math.max(...kept);
      if (most <= floor) break;
      kept[floor === 1 ? kept.lastIndexOf(most) : latest(groups, kept)] = most - 1;
    }
  }
  const leads = groups.map(({ lead, short }) => short ?? lead).join(' ');
  return warning(leads.slice(0, DOCTOR_FIX_MAX));
}

/** The index of the group still naming a source whose first source is latest in config order. */
function latest(groups: readonly FixGroup[], kept: readonly number[]): number {
  let pick = -1;
  for (const [at, { first }] of groups.entries()) {
    const rank = first ?? at;
    if ((kept[at] ?? 0) > 0 && (pick === -1 || rank > (groups[pick]?.first ?? pick))) pick = at;
  }
  return pick;
}
