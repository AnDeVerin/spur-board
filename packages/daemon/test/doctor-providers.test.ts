import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DOCTOR_FIX_MAX,
  SESSION_PROVIDER_CONTRACT,
  SPUR_MIN_VERSION,
  configSchema,
  doctorReportSchema,
  sessionSourceTokenKey,
  type DoctorCheck,
} from '@spur-board/contracts';
import { openStore, type Store } from '@spur-board/core';
import { afterEach, describe, expect, it } from 'vitest';
import { providerChecks } from '../src/doctor-providers.ts';
import { runDaemonDoctor } from '../src/doctor.ts';
import type { ModuleContext } from '../src/lifecycle.ts';
import { createLogger } from '../src/logger.ts';
import { makeHome } from './home.ts';

const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(40);
const PROBE_NOT_FOUND = { error: 'Session not found: spur-board-doctor-probe' };

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

interface SourceInput {
  name: string;
  baseUrl: string;
  idPrefix: string;
  auth?: 'token' | 'none';
  allowPlainHttp?: boolean;
}

const twoSources: SourceInput[] = [
  { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' },
  { name: 'far-away', baseUrl: 'https://far.example.test/api/', idPrefix: 'far-' },
];

function context(
  sources: readonly SourceInput[],
  secrets: Readonly<Record<string, string>> = {
    GITHUB_TOKEN: 'github-secret-canary',
    SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A,
    SESSION_SOURCE_TOKEN_FAR_AWAY: TOKEN_B,
  },
  extra: Record<string, unknown> = {},
): ModuleContext<Store> {
  const store = openStore(join(makeHome(), 'board.sqlite'));
  stores.push(store);
  const config = configSchema.parse({
    adapters: { sessionSources: sources },
    projects: [
      {
        id: 'board',
        tracker: { type: 'github-issues', repo: 'example/board', label: 'board' },
        repos: ['example/board'],
        operatorGithubLogin: 'operator',
        spurProjects: [{ name: 'operator', role: 'operator' }],
      },
    ],
    digest: { tz: 'UTC' },
    ...extra,
  });
  return {
    config,
    store,
    clock: { now: () => Date.parse('2026-11-04T08:00:00.000Z') },
    log: createLogger({ write: () => undefined }, {}).child({ module: 'doctor' }),
    state: () => 'ready',
    secrets,
    logCall: (_call, fn) => fn(),
  };
}

interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
  body: string | undefined;
}

/** A provider stub: `answer` may replace the reply for a host and route. */
function providerFetch(
  answer: (host: string, route: 'sessions' | 'info' | 'send') => Response | null = () => null,
) {
  const seen: Seen[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const route = url.pathname.endsWith('/send')
      ? 'send'
      : url.pathname.endsWith('/info')
        ? 'info'
        : 'sessions';
    const replaced = answer(url.host, route);
    if (replaced !== null) return Promise.resolve(replaced);
    if (route === 'send') return Promise.resolve(Response.json(PROBE_NOT_FOUND, { status: 404 }));
    if (route === 'info')
      return Promise.resolve(
        Response.json({ version: '1.0.0', contract: SESSION_PROVIDER_CONTRACT }),
      );
    return Promise.resolve(Response.json([]));
  };
  return { seen, fetcher };
}

const byId = (checks: readonly DoctorCheck[]) =>
  Object.fromEntries(checks.map((check) => [check.id, check]));

describe('provider doctor checks', () => {
  it('passes every provider check and sends each source its own token', async () => {
    const { seen, fetcher } = providerFetch();
    const checks = await providerChecks(context(twoSources), fetcher, 5_000);
    expect(checks).toEqual(
      ['provider.api', 'provider.token', 'provider.contract', 'provider.send'].map((id) => ({
        id,
        status: 'pass',
        blocking: false,
        fix: null,
      })),
    );
    for (const request of seen) {
      const token = request.url.host === '127.0.0.1:4410' ? TOKEN_A : TOKEN_B;
      expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
      expect(request.redirect).toBe('manual');
    }
    expect(seen.map(({ method, url }) => `${method} ${url.href}`).sort()).toEqual([
      'GET http://127.0.0.1:4410/info',
      'GET http://127.0.0.1:4410/sessions',
      'GET https://far.example.test/api/info',
      'GET https://far.example.test/api/sessions',
      'POST http://127.0.0.1:4410/sessions/prov-spur-board-doctor-probe/send',
      'POST https://far.example.test/api/sessions/far-spur-board-doctor-probe/send',
    ]);
    const probes = seen.filter(({ method }) => method === 'POST');
    expect(probes.map(({ headers }) => headers.get('idempotency-key'))).toEqual([
      'spur-board-doctor-probe',
      'spur-board-doctor-probe',
    ]);
  });

  it('names both failing sources in each aspect', async () => {
    const { fetcher } = providerFetch((_host, route) =>
      route === 'info'
        ? Response.json({ version: '1', contract: 'session-provider/1' })
        : route === 'send'
          ? Response.json({ error: 'Route not found' }, { status: 404 })
          : new Response(null, { status: 503 }),
    );
    const checks = byId(await providerChecks(context(twoSources), fetcher, 5_000));
    for (const id of ['provider.api', 'provider.contract', 'provider.send']) {
      expect(checks[id]).toMatchObject({ status: 'warning', blocking: false });
      expect(checks[id]?.fix).toContain('provider');
      expect(checks[id]?.fix).toContain('far-away');
    }
    expect(checks['provider.contract']?.fix).toContain(
      'provider answers contract "session-provider/1"',
    );
    expect(checks['provider.token']?.status).toBe('pass');
  });

  it('warns about a refused token and an unreadable contract without quoting it', async () => {
    const { fetcher } = providerFetch((host, route) => {
      if (host !== '127.0.0.1:4410') return null;
      if (route === 'sessions') return Response.json({ error: 'Unauthorized' }, { status: 401 });
      return route === 'info' ? Response.json({ contract: `has ${TOKEN_A} spaces` }) : null;
    });
    const checks = byId(await providerChecks(context(twoSources), fetcher, 5_000));
    expect(checks['provider.token']).toEqual({
      id: 'provider.token',
      status: 'warning',
      blocking: false,
      fix: "The provider refused the token: make the key's value match the provider's token, then restart the board: provider (SESSION_SOURCE_TOKEN_PROVIDER).",
    });
    expect(checks['provider.api']?.status).toBe('pass');
    expect(checks['provider.contract']?.fix).toContain('provider answers an unreadable contract');
    expect(JSON.stringify(checks)).not.toContain(TOKEN_A);
  });

  it('does not call a source without its token and names the key', async () => {
    const { seen, fetcher } = providerFetch();
    const ctx = context(twoSources, { SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A });
    const checks = byId(await providerChecks(ctx, fetcher, 5_000));
    expect(seen.every(({ url }) => url.host === '127.0.0.1:4410')).toBe(true);
    expect(checks['provider.token']).toEqual({
      id: 'provider.token',
      status: 'warning',
      blocking: false,
      fix: 'Fix secrets.env, then restart the board. Set the key, 32+ characters, no whitespace: far-away (SESSION_SOURCE_TOKEN_FAR_AWAY is not set in secrets.env).',
    });
    expect(checks['provider.api']?.fix).toContain('far-away (not checked without its token)');
  });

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
  ] as { label: string; refused: string[]; missing: [string, Missing][] }[])(
    'fits and names each token case: $label',
    async ({ refused, missing }) => {
      const names = [...refused, ...missing.map(([name]) => name)];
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
      if (refused.length > 0)
        expect(
          refused.some((name) => fix?.includes(`${name} (${sessionSourceTokenKey(name)})`)),
        ).toBe(true);
      if (missing.length > 0)
        expect(
          missing.some(([name]) => fix?.includes(`${name} (${sessionSourceTokenKey(name)} `)),
        ).toBe(true);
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

  it('sends nothing to Spur and no token to a source with auth none', async () => {
    const { seen, fetcher } = providerFetch();
    const ctx = context(
      [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-', auth: 'none' }],
      {},
    );
    const checks = await providerChecks(ctx, fetcher, 5_000);
    expect(checks.every((check) => check.status === 'pass')).toBe(true);
    expect(seen.map(({ url }) => url.port)).toEqual(['4410', '4410', '4410']);
    expect(seen.every(({ headers }) => headers.get('authorization') === null)).toBe(true);
  });

  it('passes the send probe on a second run too', async () => {
    const { fetcher } = providerFetch();
    const ctx = context(twoSources);
    for (let run = 0; run < 2; run++) {
      expect(byId(await providerChecks(ctx, fetcher, 5_000))['provider.send']?.status).toBe('pass');
    }
  });

  it('warns about plain HTTP to another host only where allowPlainHttp is in use', async () => {
    const { fetcher } = providerFetch();
    expect(
      (await providerChecks(context(twoSources), fetcher, 5_000)).map(({ id }) => id),
    ).not.toContain('provider.plain_http');
    const plain = [
      ...twoSources,
      { name: 'lan', baseUrl: 'http://10.0.0.5:4410', idPrefix: 'lan-', allowPlainHttp: true },
    ];
    const checks = byId(
      await providerChecks(
        context(plain, {
          SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A,
          SESSION_SOURCE_TOKEN_FAR_AWAY: TOKEN_B,
          SESSION_SOURCE_TOKEN_LAN: TOKEN_B,
        }),
        fetcher,
        5_000,
      ),
    );
    expect(checks['provider.plain_http']).toMatchObject({ status: 'warning', blocking: false });
    expect(checks['provider.plain_http']?.fix).toMatch(/: lan\.$/);
  });

  it('keeps every fix within the limit for ten long source names', async () => {
    const sources = Array.from({ length: 10 }, (_, i) => ({
      name: `${String(i)}${'n'.repeat(59)}`,
      baseUrl: `http://10.0.0.${String(i + 1)}:4410`,
      idPrefix: `p${String(i)}-`,
      allowPlainHttp: true,
    }));
    const { fetcher } = providerFetch(() => new Response(null, { status: 503 }));
    const checks = await providerChecks(context(sources, {}), fetcher, 5_000);
    for (const check of checks) {
      expect(check.status).toBe('warning');
      expect(check.fix?.length ?? 0).toBeLessThanOrEqual(DOCTOR_FIX_MAX);
    }
    expect(checks.find(({ id }) => id === 'provider.token')?.fix).toMatch(/and \d+ more\.$/);
  });

  it('emits no provider check without sessionSources', async () => {
    const { seen, fetcher } = providerFetch();
    expect(await providerChecks(context([]), fetcher, 5_000)).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('places the provider checks after spur.version, which reads only Spur', async () => {
    const plain = [
      ...twoSources,
      { name: 'lan', baseUrl: 'http://10.0.0.5:4410', idPrefix: 'lan-', allowPlainHttp: true },
    ];
    const infos: string[] = [];
    const { fetcher } = providerFetch();
    const spur: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/info')) infos.push(url.host);
      if (url.port === '4310' && url.pathname.endsWith('/info'))
        return Promise.resolve(Response.json({ version: SPUR_MIN_VERSION }));
      if (url.port === '4310' && url.pathname.endsWith('/send'))
        return Promise.resolve(Response.json(PROBE_NOT_FOUND, { status: 404 }));
      return fetcher(input, init);
    };
    const report = await runDaemonDoctor(
      context(plain, {
        GITHUB_TOKEN: 'github-secret-canary',
        SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A,
        SESSION_SOURCE_TOKEN_FAR_AWAY: TOKEN_B,
        SESSION_SOURCE_TOKEN_LAN: TOKEN_B,
      }),
      '1.2.3',
      spur,
    );
    const ids = report.checks.map(({ id }) => id);
    const at = ids.indexOf('spur.version');
    expect(ids.slice(at, at + 6)).toEqual([
      'spur.version',
      'provider.api',
      'provider.token',
      'provider.contract',
      'provider.send',
      'provider.plain_http',
    ]);
    expect(byId(report.checks)['spur.version']?.status).toBe('pass');
    expect(infos.filter((host) => host === '127.0.0.1:4310')).toHaveLength(1);
    const guide = readFileSync(new URL('../../../TROUBLESHOOTING.md', import.meta.url), 'utf8');
    for (const id of ids.filter((entry) => entry.startsWith('provider.')))
      expect(guide).toContain(`\n### ${id}\n`);
  });

  it('keeps a report with every feature and providers within 30 checks', async () => {
    const ctx = context(
      [
        ...twoSources,
        { name: 'lan', baseUrl: 'http://10.0.0.5:4410', idPrefix: 'lan-', allowPlainHttp: true },
      ],
      {
        GITHUB_TOKEN: 'github-secret-canary',
        JIRA_EMAIL: 'email@example.test',
        JIRA_API_TOKEN: 'jira-secret-canary',
        SLACK_BOT_TOKEN: 'slack-secret-canary',
        SLACK_APP_TOKEN: 'app-secret-canary',
        SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A,
        SESSION_SOURCE_TOKEN_FAR_AWAY: TOKEN_B,
      },
      {
        projects: [
          {
            id: 'board',
            tracker: { type: 'github-issues', repo: 'example/board', label: 'board' },
            repos: ['example/board'],
            operatorGithubLogin: 'operator',
            spurProjects: [],
            columns: [
              { id: 'todo' },
              {
                id: 'ready-for-dev',
                source: { type: 'tracker', project: 'acme/7', field: 'Status', value: 'Ready' },
              },
              { id: 'dev' },
              { id: 'external-review', approvalRule: 'github-rules' },
              { id: 'done' },
            ],
          },
          {
            id: 'jira',
            tracker: {
              type: 'jira',
              baseUrl: 'https://jira.example.test',
              jql: 'project = BOARD',
              doneStatuses: ['Done'],
              readyStatuses: ['Ready'],
              projectKeys: ['BOARD'],
            },
            repos: ['example/other'],
            operatorGithubLogin: 'operator',
            spurProjects: [],
          },
        ],
        operator: { slack: 'U0000000000' },
        slack: {
          command: '/board',
          appId: 'A123ABC',
          channels: { orchestrators: 'C000000001', feed: 'C000000002', reviews: 'C000000003' },
        },
        web: { port: 7878, publicOrigin: 'http://127.0.0.1:7878' },
      },
    );
    const report = await runDaemonDoctor(ctx, '1.2.3', () =>
      Promise.resolve(Response.json({}, { status: 500 })),
    );
    const ids = report.checks.map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining(['github.review_rule', 'github.mirror']));
    expect(ids).toEqual(expect.arrayContaining(['slack.reviews_member', 'web.listening']));
    expect(ids).toContain('provider.plain_http');
    expect(ids.length).toBeLessThanOrEqual(30);
    expect(doctorReportSchema.parse(report)).toEqual(report);
  });
});
