// Shared fixtures of the provider doctor tests: a daemon context and a provider stub.
import { join } from 'node:path';
import { SESSION_PROVIDER_CONTRACT, configSchema, type DoctorCheck } from '@spur-board/contracts';
import { openStore, type Store } from '@spur-board/core';
import type { ModuleContext } from '../src/lifecycle.ts';
import { createLogger } from '../src/logger.ts';
import { makeHome } from './home.ts';

export const TOKEN_A = 'a'.repeat(32);
export const TOKEN_B = 'b'.repeat(40);
export const PROBE_NOT_FOUND = { error: 'Session not found: spur-board-doctor-probe' };

const stores: Store[] = [];
/** Closes the stores `context` opened; call it in `afterEach`. */
export async function closeStores(): Promise<void> {
  for (const store of stores.splice(0)) await store.close();
}

/** A store closed by `closeStores`, for many contexts in one test. */
export function trackedStore(): Store {
  const store = openStore(join(makeHome(), 'board.sqlite'));
  stores.push(store);
  return store;
}

interface SourceInput {
  name: string;
  baseUrl: string;
  idPrefix: string;
  auth?: 'token' | 'none';
  allowPlainHttp?: boolean;
}

export const twoSources: SourceInput[] = [
  { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' },
  { name: 'far-away', baseUrl: 'https://far.example.test/api/', idPrefix: 'far-' },
];

export function context(
  sources: readonly SourceInput[],
  secrets: Readonly<Record<string, string>> = {
    GITHUB_TOKEN: 'github-secret-canary',
    SESSION_SOURCE_TOKEN_PROVIDER: TOKEN_A,
    SESSION_SOURCE_TOKEN_FAR_AWAY: TOKEN_B,
  },
  extra: Record<string, unknown> = {},
  shared?: Store,
): ModuleContext<Store> {
  const store = shared ?? trackedStore();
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
export function providerFetch(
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

export const byId = (checks: readonly DoctorCheck[]) =>
  Object.fromEntries(checks.map((check) => [check.id, check]));
