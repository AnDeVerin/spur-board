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
 * Each probe carries the source's own headers, `boardVersion` among them, under its own
 * `deadlineMs`; a failing check is a warning that names the failing sources. No token reaches a
 * fix.
 */
export async function providerChecks(
  ctx: ModuleContext<Store>,
  fetcher: typeof fetch,
  deadlineMs: number,
  boardVersion?: string,
): Promise<Check[]> {
  const providers = sessionSources(ctx.config).filter((source) => source.name !== undefined);
  if (providers.length === 0) return [];
  const findings = await Promise.all(
    providers.map((source) => probeProvider(ctx, fetcher, deadlineMs, source, boardVersion)),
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
  boardVersion: string | undefined,
): Promise<ProviderFinding> {
  const name = source.name ?? source.id;
  const headers = sessionSourceHeaders(ctx.config, source.id, ctx.secrets, boardVersion);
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
 * own lead. Both name the key, never its value; a tight fix names a source without its key.
 */
function tokenCheck(findings: readonly ProviderFinding[]): Check {
  const group = (refused: boolean, lead: string, short: string): FixGroup => ({
    lead,
    short,
    entries: findings.flatMap(({ name, token }, at) => {
      if (token?.refused !== refused) return [];
      const key = sessionSourceTokenKey(name);
      const reason = token.entry.startsWith(`${key} `)
        ? `${name} (the key${token.entry.slice(key.length)})`
        : name;
      const forms = refused
        ? [`${name} (${key})`, name]
        : [`${name} (${token.entry})`, reason, name];
      return [{ forms, at }];
    }),
  });
  const groups = [
    group(true, TOKEN_REFUSED_LEAD, TOKEN_REFUSED_SHORT),
    group(false, TOKEN_MISSING_LEAD, TOKEN_MISSING_SHORT),
  ].filter(({ entries }) => entries.length > 0);
  if (groups.length === 0) {
    return { id: 'provider.token', status: 'pass', blocking: false, fix: null };
  }
  return fittedGroups('provider.token', groups);
}

const TOKEN_REFUSED_LEAD =
  "The provider refused the token: make the key's value match the provider's token, then restart the board: ";
const TOKEN_MISSING_LEAD =
  'Fix secrets.env, then restart the board. Set the key to the token the provider accepts, 32+ characters, no whitespace: ';
/** The leads when the full ones leave no room; each missing-key entry already says why. */
const TOKEN_REFUSED_SHORT =
  "Token refused; make the key's value match the provider's token, then restart the board: ";
const TOKEN_MISSING_SHORT = 'Fix secrets.env, then restart the board: ';

/** A warning `lead` + the names, as many as fit in `DOCTOR_FIX_MAX`, then "and N more". */
function fitted(id: string, names: readonly string[], lead: string): Check {
  const entries = names.map((name, at) => ({ forms: [name], at }));
  return fittedGroups(id, [{ lead, entries }]);
}

interface FixGroup {
  lead: string;
  /** The lead to use when the full leads do not fit; `lead` without one. */
  short?: string;
  /** Each source's entry from the fullest form to the most compact, and its config index. */
  entries: readonly { forms: readonly string[]; at: number }[];
}

/**
 * A warning of each group's lead + its first names, the rest as "and N more", the groups joined
 * by a space, within `DOCTOR_FIX_MAX`. Of the fixes that fit it takes the one naming the longest
 * run of failing sources in config order, then naming the most groups, then the most sources,
 * then with the fullest entries, then with the full leads; the first that fits wins a tie. With
 * one group and one entry form this is the longest list of names that fits.
 */
function fittedGroups(id: string, groups: readonly FixGroup[]): Check {
  const forms = Math.max(...groups.flatMap(({ entries }) => entries.map((e) => e.forms.length)));
  const order = groups
    .flatMap(({ entries }, group) => entries.map(({ at }, index) => ({ at, group, index })))
    .sort((a, b) => a.at - b.at);
  const render = (kept: readonly number[], form: number, short: boolean) =>
    groups
      .map(({ lead, short: brief, entries }, at) => {
        const shown = kept[at] ?? 0;
        const more = entries.length - shown;
        const listed = entries
          .slice(0, shown)
          .map((entry) => entry.forms[Math.min(form, entry.forms.length - 1)])
          .join(', ');
        const tail = more === 0 ? '.' : `${shown > 0 ? ', ' : ''}and ${String(more)} more.`;
        return `${short ? (brief ?? lead) : lead}${listed}${tail}`;
      })
      .join(' ');
  const score = (kept: readonly number[], form: number, short: boolean) => {
    const run = order.findIndex(({ group, index }) => index >= (kept[group] ?? 0));
    return [
      run === -1 ? order.length : run,
      kept.filter((shown) => shown > 0).length,
      kept.reduce((sum, shown) => sum + shown, 0),
      -form,
      short ? 0 : 1,
    ];
  };
  let best: { fix: string; score: number[] } | null = null;
  for (const kept of counts(groups.map(({ entries }) => entries.length))) {
    for (let form = 0; form < forms; form++) {
      for (const short of [false, true]) {
        const fix = render(kept, form, short);
        if (fix.length > DOCTOR_FIX_MAX) continue;
        const candidate = { fix, score: score(kept, form, short) };
        if (best === null || ahead(candidate.score, best.score)) best = candidate;
      }
    }
  }
  if (best !== null) return { id, status: 'warning', blocking: false, fix: best.fix };
  const leads = groups.map(({ lead, short }) => short ?? lead).join(' ');
  return { id, status: 'warning', blocking: false, fix: leads.slice(0, DOCTOR_FIX_MAX) };
}

/** Every vector of per-group name counts, from all names down to none. */
function* counts(sizes: readonly number[]): Generator<number[]> {
  const [size, ...rest] = sizes;
  if (size === undefined) {
    yield [];
    return;
  }
  for (let shown = size; shown >= 0; shown--) {
    for (const tail of counts(rest)) yield [shown, ...tail];
  }
}

/** Whether score `a` is better than `b`, compared field by field. */
function ahead(a: readonly number[], b: readonly number[]): boolean {
  for (const [at, value] of a.entries()) {
    const other = b[at] ?? 0;
    if (value !== other) return value > other;
  }
  return false;
}
