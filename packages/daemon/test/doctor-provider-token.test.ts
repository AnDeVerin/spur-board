import { DOCTOR_FIX_MAX, sessionSourceTokenKey } from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { providerChecks } from '../src/doctor-providers.ts';
import {
  byId,
  closeStores,
  context,
  providerFetch,
  TOKEN_A,
  twoSources,
} from './provider-fixture.ts';

afterEach(closeStores);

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
    const fix = checks['provider.token']?.fix ?? '';
    expect(fix.length).toBeLessThanOrEqual(DOCTOR_FIX_MAX);
    for (const secret of [TOKEN_A, 'aaaa']) expect(JSON.stringify(checks)).not.toContain(secret);
  });

  it('keeps both token cases within the limit, naming the rest as more', async () => {
    const sources = ['r1', 'r2', 'r3', 'm1', 'm2', 'm3'].map((name, i) => ({
      name,
      baseUrl: `http://127.0.0.1:${String(4410 + i)}`,
      idPrefix: `${name}-`,
    }));
    const refused = Object.fromEntries(
      ['R1', 'R2', 'R3'].map((key) => [`SESSION_SOURCE_TOKEN_${key}`, TOKEN_A]),
    );
    const { fetcher } = providerFetch((_host, route) =>
      route === 'sessions' ? new Response(null, { status: 401 }) : null,
    );
    const fix = byId(await providerChecks(context(sources, refused), fetcher, 5_000))[
      'provider.token'
    ]?.fix;
    expect(fix?.length ?? 0).toBeLessThanOrEqual(DOCTOR_FIX_MAX);
    expect(fix).toBe(
      "Token refused; make the key's value match the provider's token: r1 (SESSION_SOURCE_TOKEN_R1), r2 (SESSION_SOURCE_TOKEN_R2), and 1 more. Fix secrets.env, then restart the board: m1 (SESSION_SOURCE_TOKEN_M1 is not set in secrets.env), m2 (SESSION_SOURCE_TOKEN_M2 is not set in secrets.env), and 1 more.",
    );
    expect(fix).not.toContain(TOKEN_A);
  });

  // Each missing kind: no key, a short key, a key with whitespace; `refused` sources answer 401.
  const MISSING = {
    unset: undefined,
    short: 'short-secret-value',
    space: `${'w'.repeat(20)} ${'w'.repeat(20)}`,
  } as const;
  type Missing = keyof typeof MISSING;
  const many = (prefix: string, kind: Missing): [string, Missing][] =>
    [1, 2, 3, 4].map((i) => [`${prefix}-${String(i)}`, kind]);
  const kinds = Object.keys(MISSING) as Missing[];
  it.each([
    { label: 'refused only', refused: ['provider'], missing: [] },
    ...kinds.map((kind) => ({ label: `${kind} only`, refused: [], missing: [['far-away', kind]] })),
    ...kinds.map((kind) => ({
      label: `refused + ${kind}`,
      refused: ['provider'],
      missing: [['far-away', kind]],
    })),
    ...kinds.map((kind) => ({
      label: `remote-east refused + remote-west ${kind}`,
      refused: ['remote-east'],
      missing: [['remote-west', kind]],
    })),
    ...kinds.map((kind) => ({
      label: `many refused + many ${kind}`,
      refused: ['remote-a', 'remote-b', 'remote-c', 'remote-d'],
      missing: many('remote-m', kind),
    })),
    {
      label: 'many refused + mixed missing',
      refused: ['remote-a', 'remote-b', 'remote-c'],
      missing: [
        ['remote-x', 'short'],
        ['remote-y', 'space'],
        ['remote-z', 'unset'],
      ],
    },
    // Too long for a name of each case: the case of the first failing source keeps its name.
    {
      label: 'missing first, 2 refused + 2 short, 19-char names',
      refused: ['staging-remote-eu-3', 'staging-remote-eu-4'],
      missing: [
        ['staging-remote-eu-1', 'short'],
        ['staging-remote-eu-2', 'short'],
      ],
      missingFirst: true,
      tight: true,
    },
    {
      label: 'missing first, 1 refused (28 chars) + 1 short (22 chars)',
      refused: ['staging-remote-eu-refused-01'],
      missing: [['staging-remote-eu-sh-1', 'short']],
      missingFirst: true,
      tight: true,
    },
    {
      label: 'refused first, 1 refused (28 chars) + 1 short (22 chars)',
      refused: ['staging-remote-eu-refused-01'],
      missing: [['staging-remote-eu-sh-1', 'short']],
      tight: true,
    },
  ] as {
    label: string;
    refused: string[];
    missing: [string, Missing][];
    missingFirst?: boolean;
    tight?: boolean;
  }[])(
    'fits and names each token case: $label',
    async ({ refused, missing, missingFirst = false, tight = false }) => {
      const absent = missing.map(([name]) => name);
      const names = missingFirst ? [...absent, ...refused] : [...refused, ...absent];
      const sources = names.map((name, i) => ({
        name,
        baseUrl: `http://127.0.0.1:${String(4500 + i)}`,
        idPrefix: `${name}-`,
      }));
      const secrets: Record<string, string> = {};
      for (const name of refused) secrets[sessionSourceTokenKey(name)] = TOKEN_A;
      for (const [name, kind] of missing) {
        const value = MISSING[kind];
        if (value !== undefined) secrets[sessionSourceTokenKey(name)] = value;
      }
      const { fetcher } = providerFetch((_host, route) =>
        route === 'sessions' ? new Response(null, { status: 401 }) : null,
      );
      const fix = byId(await providerChecks(context(sources, secrets), fetcher, 5_000))[
        'provider.token'
      ]?.fix;
      expect(fix?.length ?? Infinity).toBeLessThanOrEqual(DOCTOR_FIX_MAX);
      const named = (name: string) => fix?.includes(`${name} (${sessionSourceTokenKey(name)}`);
      const first = names[0] ?? '';
      expect(named(first), first).toBe(true);
      // A tight row names one case only; every other row names a source of each case.
      const cases = [refused, absent].filter((group) => group.length > 0);
      expect(cases.filter((group) => group.some(named)).length).toBe(tight ? 1 : cases.length);
      for (const secret of [TOKEN_A, ...Object.values(MISSING)]) {
        if (secret === undefined) continue;
        for (let at = 0; at + 8 <= secret.length; at++)
          expect(fix).not.toContain(secret.slice(at, at + 8));
      }
    },
  );

  it('names a short key beside a refused source with long names (#1123 review)', async () => {
    const sources = ['remote-east', 'remote-west'].map((name, i) => ({
      name,
      baseUrl: `http://127.0.0.1:${String(4600 + i)}`,
      idPrefix: `${name}-`,
    }));
    const { fetcher } = providerFetch((host, route) =>
      host === '127.0.0.1:4600' && route === 'sessions'
        ? new Response(null, { status: 401 })
        : null,
    );
    const secrets = {
      SESSION_SOURCE_TOKEN_REMOTE_EAST: TOKEN_A,
      SESSION_SOURCE_TOKEN_REMOTE_WEST: 'short-secret-value',
    };
    const fix = byId(await providerChecks(context(sources, secrets), fetcher, 5_000))[
      'provider.token'
    ]?.fix;
    expect(fix).toBe(
      "Token refused; make the key's value match the provider's token: remote-east (SESSION_SOURCE_TOKEN_REMOTE_EAST). Fix secrets.env, then restart the board: remote-west (SESSION_SOURCE_TOKEN_REMOTE_WEST in secrets.env is shorter than 32 characters).",
    );
  });
});
