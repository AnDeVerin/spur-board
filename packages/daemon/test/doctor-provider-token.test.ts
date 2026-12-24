import { DOCTOR_FIX_MAX, sessionSourceTokenKey } from '@spur-board/contracts';
import type { Store } from '@spur-board/core';
import { afterEach, describe, expect, it } from 'vitest';
import { providerChecks } from '../src/doctor-providers.ts';
import {
  byId,
  closeStores,
  context,
  providerFetch,
  TOKEN_A,
  trackedStore,
  twoSources,
} from './provider-fixture.ts';

afterEach(closeStores);

/** The values of each failing kind: `refused` sources hold a token the provider answers 401 to. */
const VALUES = {
  refused: TOKEN_A,
  unset: undefined,
  short: 'short-secret-value',
  space: `${'w'.repeat(20)} ${'w'.repeat(20)}`,
} as const;
type Kind = keyof typeof VALUES;
const MISSING_KINDS = ['unset', 'short', 'space'] as const;

/** `name (<error>)` as `sessionSourceHeaders` words it on main. */
function oldError(name: string, kind: Exclude<Kind, 'refused'>): string {
  const key = sessionSourceTokenKey(name);
  if (kind === 'unset') return `${key} is not set in secrets.env`;
  if (kind === 'short') return `${key} in secrets.env is shorter than 32 characters`;
  return `${key} in secrets.env contains whitespace`;
}

/** A copy of main's `provider.token` fix: one lead, the sources in config order, "and N more". */
function oracle(sources: readonly [string, Kind][]): string {
  const lead =
    'Set SESSION_SOURCE_TOKEN_<NAME> in secrets.env (the source name in upper case with - as _, at least 32 characters) to the token the provider accepts, then restart the board: ';
  const names = sources.map(([name, kind]) =>
    kind === 'refused' ? `${name} (token refused)` : `${name} (${oldError(name, kind)})`,
  );
  for (let kept = names.length; kept >= 0; kept--) {
    const more = names.length - kept;
    const listed = names.slice(0, kept).join(', ');
    const tail = more === 0 ? '.' : `${kept > 0 ? ', ' : ''}and ${String(more)} more.`;
    const fix = `${lead}${listed}${tail}`;
    if (fix.length <= DOCTOR_FIX_MAX) return fix;
  }
  return lead.slice(0, DOCTOR_FIX_MAX);
}

/** Whether `fix` lists `name` as an entry, with or without its key. */
const names = (fix: string, name: string) =>
  new RegExp(`(?:: |, )${name}(?: \\(|, |\\.)`).test(fix);

/** The `provider.token` fix for `sources` in config order. */
async function tokenFix(sources: readonly [string, Kind][], store?: Store): Promise<string> {
  const secrets: Record<string, string> = {};
  for (const [name, kind] of sources) {
    const value = VALUES[kind];
    if (value !== undefined) secrets[sessionSourceTokenKey(name)] = value;
  }
  const config = sources.map(([name], i) => ({
    name,
    baseUrl: `http://127.0.0.1:${String(4500 + i)}`,
    idPrefix: `${name}-`,
  }));
  const { fetcher } = providerFetch((_host, route) =>
    route === 'sessions' ? new Response(null, { status: 401 }) : null,
  );
  const checks = byId(await providerChecks(context(config, secrets, {}, store), fetcher, 5_000));
  return checks['provider.token']?.fix ?? '';
}

/** The properties every `provider.token` fix keeps; returns the first broken one. */
function broken(sources: readonly [string, Kind][], fix: string): string | null {
  if (fix.length > DOCTOR_FIX_MAX) return `${String(fix.length)} characters`;
  if (!fix.includes('restart the board')) return 'no restart';
  const before = oracle(sources);
  const lost = sources.find(([name]) => names(before, name) && !names(fix, name));
  if (lost !== undefined) return `main named ${lost[0]}`;
  for (const value of Object.values(VALUES)) {
    if (value === undefined) continue;
    for (let at = 0; at + 8 <= value.length; at++)
      if (fix.includes(value.slice(at, at + 8))) return 'a token piece';
  }
  return null;
}

describe('provider.token fix with both cases', () => {
  it('names a refused source and a source without a usable key each under its own case', async () => {
    const { fetcher } = providerFetch((host, route) =>
      host === '127.0.0.1:4410' && route === 'sessions'
        ? Response.json({ error: 'Forbidden' }, { status: 403 })
        : null,
    );
    const ctx = context(twoSources, { SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A });
    const checks = byId(await providerChecks(ctx, fetcher, 5_000));
    expect(checks['provider.token']).toEqual({
      id: 'provider.token',
      status: 'warning',
      blocking: false,
      fix: "The provider refused the token: make the key's value match the provider's token, then restart the board: provider (SESSION_SOURCE_TOKEN_PROVIDER). Fix secrets.env, then restart the board. Set the key, 32+ characters, no whitespace: far-away (SESSION_SOURCE_TOKEN_FAR_AWAY is not set in secrets.env).",
    });
    for (const secret of [TOKEN_A, 'aaaa']) expect(JSON.stringify(checks)).not.toContain(secret);
  });

  it.each([
    {
      label: 'remote-east refused, remote-west short (#1123)',
      sources: [
        ['remote-east', 'refused'],
        ['remote-west', 'short'],
      ],
      fix: "Token refused; make the key's value match the provider's token, then restart the board: remote-east (SESSION_SOURCE_TOKEN_REMOTE_EAST). Fix secrets.env, then restart the board: remote-west (SESSION_SOURCE_TOKEN_REMOTE_WEST in secrets.env is shorter than 32 characters).",
    },
    {
      label: 'a 90-character name refused first, remote-west short (#1123)',
      sources: [
        [`remote-${'l'.repeat(83)}`, 'refused'],
        ['remote-west', 'short'],
      ],
      fix: `Token refused; make the key's value match the provider's token, then restart the board: remote-${'l'.repeat(83)}. Fix secrets.env, then restart the board: remote-west (the key in secrets.env is shorter than 32 characters).`,
    },
    {
      label: 'remote-source-1 to 4 refused (#1123)',
      sources: [1, 2, 3, 4].map((i) => [`remote-source-${String(i)}`, 'refused']),
      fix: "The provider refused the token: make the key's value match the provider's token, then restart the board: remote-source-1, remote-source-2, remote-source-3, remote-source-4.",
    },
    {
      label: 'three refused, three unset',
      sources: [
        ['r1', 'refused'],
        ['r2', 'refused'],
        ['r3', 'refused'],
        ['m1', 'unset'],
        ['m2', 'unset'],
        ['m3', 'unset'],
      ],
      fix: "Token refused; make the key's value match the provider's token, then restart the board: r1, r2, r3. Fix secrets.env, then restart the board: m1 (the key is not set in secrets.env), m2 (the key is not set in secrets.env), m3 (the key is not set in secrets.env).",
    },
  ] as { label: string; sources: [string, Kind][]; fix: string }[])(
    'fits a reviewed case: $label',
    async ({ sources, fix }) => {
      const actual = await tokenFix(sources);
      expect(actual).toBe(fix);
      expect(broken(sources, actual)).toBeNull();
    },
  );

  it('keeps every property over a grid of names, counts, kinds and orders', async () => {
    const store = trackedStore();
    const grid: [string, Kind][][] = [];
    for (const length of [1, 8, 15, 19, 28, 40, 60, 90, 140]) {
      const name = (i: number) => `${'abcdefgh'.charAt(i)}${'x'.repeat(length - 1)}`;
      for (let refused = 0; refused <= 4; refused++) {
        for (let missing = 0; missing <= 4; missing++) {
          if (refused + missing === 0) continue;
          for (const kind of [...MISSING_KINDS, 'mixed'] as const) {
            if (missing === 0 && kind !== 'unset') continue;
            const r = Array.from({ length: refused }, (): Kind => 'refused');
            const m = Array.from({ length: missing }, (_, i): Kind =>
              kind === 'mixed' ? (MISSING_KINDS[i % 3] ?? 'unset') : kind,
            );
            const mixed = Array.from({ length: Math.max(refused, missing) }, (_, i) => [
              ...r.slice(i, i + 1),
              ...m.slice(i, i + 1),
            ]).flat();
            const orders =
              refused === 0 || missing === 0 ? [[...r, ...m]] : [[...r, ...m], [...m, ...r], mixed];
            for (const kinds of orders)
              grid.push(kinds.map((k, i): [string, Kind] => [name(i), k]));
          }
        }
      }
    }
    const failures: string[] = [];
    for (const sources of grid) {
      const why = broken(sources, await tokenFix(sources, store));
      if (why !== null) failures.push(`${JSON.stringify(sources)}: ${why}`);
    }
    expect(grid.length).toBeGreaterThan(1_000);
    expect(failures.slice(0, 5)).toEqual([]);
  }, 60_000);
});
