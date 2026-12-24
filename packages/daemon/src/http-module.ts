import {
  SESSION_STATUSES,
  apiBaseUrl,
  fetchWithinBase,
  sessionSource,
  sessionSourceForId,
  sessionSourceHeaders,
  sessionSourceRedirectScope,
  type Config,
  type RedirectScope,
} from '@spur-board/contracts';
import type { ServerResponse } from 'node:http';
import {
  createApiServer,
  createIntegrationServer,
  createWebServer,
  listenApiServer,
  listenIntegrationServer,
  verifyIntegrationToken,
  verifyOperatorToken,
  type LiveSession,
  type ApiOptions,
  type OperationRegistry,
  type Store,
} from '@spur-board/core';
import { z } from 'zod';
import type { Module, ModuleContext } from './lifecycle.ts';
import { runDaemonDoctor } from './doctor.ts';

const SESSION_TIMEOUT_MS = 5_000;
const sessionDetailWire = z.object({
  id: z.string(),
  project: z.string().min(1),
  status: z.enum(SESSION_STATUSES),
});

/** Port of an http listener address; URL parsing drops the default port 80, so restore it. */
export function listenerPort(address: string): number {
  return Number(new URL(address).port || 80);
}

/**
 * Fetch one session after a snapshot miss; 404 is a confirmed unknown session. A session
 * provider (`provider`) sends its `headers`; with a redirect `scope` (a token source) it
 * follows redirects only inside it, else as plain fetch does.
 */
export async function lookupLiveSession(
  baseUrl: string,
  id: string,
  fetcher: typeof fetch = fetch,
  provider?: { headers: Readonly<Record<string, string>>; scope?: RedirectScope | undefined },
): Promise<LiveSession | null> {
  const url = new URL(`sessions/${encodeURIComponent(id)}`, apiBaseUrl(baseUrl));
  const signal = AbortSignal.timeout(SESSION_TIMEOUT_MS);
  const init: RequestInit =
    provider === undefined ? { signal } : { signal, headers: { ...provider.headers } };
  const response =
    provider?.scope === undefined
      ? await fetcher(url, init)
      : await fetchWithinBase(fetcher, provider.scope, url, init);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Session lookup failed with HTTP ${String(response.status)}`);
  const detail = sessionDetailWire.safeParse(await response.json());
  if (!detail.success || detail.data.id !== id) throw new Error('Invalid session detail response');
  return { project: detail.data.project, status: detail.data.status };
}

/**
 * Look a session up at the one session source that owns its id (`sessionSourceForId`), with
 * that source's token; a provider without a usable token is not asked and the lookup fails.
 */
export async function lookupSessionInSources(
  config: Pick<Config, 'adapters'>,
  secrets: Readonly<Record<string, string>>,
  id: string,
  fetcher?: typeof fetch,
): Promise<LiveSession | null> {
  const source = sessionSource(config, sessionSourceForId(config, id));
  if (source === undefined) return null;
  const headers = sessionSourceHeaders(config, source.id, secrets);
  if (!headers.ok) throw new Error(`Session lookup not made: ${headers.error}`);
  return lookupLiveSession(
    source.baseUrl,
    id,
    fetcher,
    source.name === undefined
      ? undefined
      : { headers: headers.value, scope: sessionSourceRedirectScope(config, source.id) },
  );
}

/** Start and close the API as a daemon module, with runtime ports from its context. */
export function createHttpModule(
  ctx: ModuleContext<Store>,
  options: {
    fetcher?: typeof fetch;
    registry?: OperationRegistry;
    afterOperation?: (response: ServerResponse) => void | Promise<void>;
    runOperation?: ApiOptions['runOperation'];
    onListening?: (address: string) => void;
    productVersion?: string;
    doctor?: ApiOptions['doctor'];
    webListening?: () => boolean;
    firstPollDone?: ApiOptions['firstPollDone'];
    instance?: string;
  } = {},
): Module {
  let app: Awaited<ReturnType<typeof createApiServer>> | undefined;
  return {
    async start(signal) {
      const aborted = (): boolean => signal.aborted;
      if (aborted()) return;
      const server = await createApiServer({
        store: ctx.store,
        config: ctx.config,
        port: ctx.config.http.port,
        ...(options.instance === undefined ? {} : { instance: options.instance }),
        ready: () => ctx.state() === 'ready',
        stopping: () => ctx.state() === 'stopping',
        clock: ctx.clock,
        lookupSession: (id) =>
          ctx.logCall('spur.session.lookup', () =>
            lookupSessionInSources(ctx.config, ctx.secrets, id, options.fetcher),
          ),
        verifyToken: (token) =>
          verifyOperatorToken(ctx.store, token, new Date(ctx.clock.now()), (err) => {
            ctx.log.warn({ err }, 'token use not recorded');
          }),
        registry: options.registry ?? {},
        ...(options.afterOperation === undefined ? {} : { afterOperation: options.afterOperation }),
        ...(options.runOperation === undefined ? {} : { runOperation: options.runOperation }),
        doctor:
          options.doctor ??
          (() =>
            runDaemonDoctor(ctx, options.productVersion ?? 'unknown', options.fetcher, {
              webListening: options.webListening,
            })),
        ...(options.firstPollDone === undefined ? {} : { firstPollDone: options.firstPollDone }),
        ...(options.productVersion === undefined ? {} : { productVersion: options.productVersion }),
        logRequest: ({ requestId, method, url, status, tokenName }) => {
          const path = new URL(url, 'http://127.0.0.1').pathname;
          ctx.log.info(
            { requestId, method, path, status, ...(tokenName === undefined ? {} : { tokenName }) },
            'http request',
          );
        },
        logError: ({ requestId, err }) => {
          ctx.log.error({ err, requestId }, 'http request failed');
        },
      });
      try {
        if (aborted()) return;
        const address = await listenApiServer(server, ctx.config.http.port);
        if (aborted()) return;
        options.onListening?.(address);
        app = server;
        ctx.log.info({ port: listenerPort(address) }, 'http listening');
      } finally {
        if (app !== server) await server.close();
      }
    },
    async stop() {
      const server = app;
      app = undefined;
      if (server !== undefined) await server.close();
    },
  };
}

/** Optional browser listener: a bind failure must not take down the agent API. */
export function createWebModule(
  ctx: ModuleContext<Store>,
  options: {
    registry: OperationRegistry;
    runOperation?: ApiOptions['runOperation'];
    afterOperation?: ApiOptions['afterOperation'];
    firstPollDone?: ApiOptions['firstPollDone'];
    webRoot?: string | URL;
    onListening?: (address: string) => void;
    instance?: string;
    productVersion?: string;
  },
): Module & { listening(): boolean } {
  let app: Awaited<ReturnType<typeof createWebServer>> | undefined;
  return {
    listening: () => app !== undefined,
    async start(signal) {
      const aborted = (): boolean => signal.aborted;
      if (aborted()) return;
      let server: Awaited<ReturnType<typeof createWebServer>> | undefined;
      try {
        server = await createWebServer({
          store: ctx.store,
          config: ctx.config,
          clock: ctx.clock,
          registry: options.registry,
          ready: () => ctx.state() === 'ready',
          stopping: () => ctx.state() === 'stopping',
          ...(options.runOperation === undefined ? {} : { runOperation: options.runOperation }),
          ...(options.afterOperation === undefined
            ? {}
            : { afterOperation: options.afterOperation }),
          ...(options.firstPollDone === undefined ? {} : { firstPollDone: options.firstPollDone }),
          webRoot: options.webRoot ?? new URL('./web/', import.meta.url),
          logRequest: (entry) => {
            ctx.log.info(entry, 'web request');
          },
          logError: ({ requestId, err }) => {
            ctx.log.error({ requestId, err }, 'web request failed');
          },
          logStreamError: ({ err, step }) => {
            ctx.log.warn({ err, step }, 'event stream read failed');
          },
          ...(options.instance === undefined ? {} : { instance: options.instance }),
          ...(options.productVersion === undefined
            ? {}
            : { productVersion: options.productVersion }),
        });
        if (aborted()) return;
        const address = await server.listen({ host: '127.0.0.1', port: ctx.config.web.port ?? 0 });
        if (aborted()) return;
        options.onListening?.(address);
        app = server;
        ctx.log.info({ port: listenerPort(address) }, 'web listening');
      } catch (err) {
        ctx.log.error({ err, port: ctx.config.web.port }, 'web listener failed');
      } finally {
        if (server !== undefined && app !== server) await server.close();
      }
    },
    async stop() {
      const server = app;
      app = undefined;
      await server?.close();
    },
  };
}

/** How often a failed integration bind is tried again, on the same address. */
const INTEGRATION_RETRY_MS = 10_000;

const errorCode = (err: unknown): string | undefined =>
  err instanceof Error && 'code' in err ? String(err.code) : undefined;

/**
 * Optional read-only listener for integration tokens: a bind failure must not stop the daemon.
 * A failed bind is retried every `retryMs` on `integrations.bind` only, and logged again only
 * when its error code changes, so an address that comes up later (a VPN interface) is served.
 */
export function createIntegrationModule(
  ctx: ModuleContext<Store>,
  options: {
    registry: OperationRegistry;
    onListening?: (address: string) => void;
    retryMs?: number;
  },
): Module {
  const port = ctx.config.integrations.port ?? 0;
  const host = ctx.config.integrations.bind;
  const retryMs = options.retryMs ?? INTEGRATION_RETRY_MS;
  let app: ReturnType<typeof createIntegrationServer> | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let attempt: Promise<void> = Promise.resolve();
  let failed: { code: string | undefined } | undefined;

  async function bind(server: ReturnType<typeof createIntegrationServer>): Promise<void> {
    try {
      const address = await listenIntegrationServer(server, port);
      if (stopped) return;
      options.onListening?.(address);
      ctx.log.info({ host, port: listenerPort(address) }, 'integrations listening');
    } catch (err) {
      if (stopped) return;
      const code = errorCode(err);
      if (failed === undefined || failed.code !== code)
        ctx.log.error({ err, host, port }, 'integrations listener failed');
      failed = { code };
      timer = setTimeout(() => {
        timer = undefined;
        attempt = bind(server);
      }, retryMs);
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    await attempt;
    const server = app;
    app = undefined;
    await server?.close();
  }

  return {
    async start(signal) {
      if (signal.aborted) return;
      try {
        app = createIntegrationServer({
          store: ctx.store,
          config: ctx.config,
          port,
          ready: () => ctx.state() === 'ready',
          stopping: () => ctx.state() === 'stopping',
          clock: ctx.clock,
          registry: options.registry,
          verifyToken: (token) =>
            verifyIntegrationToken(ctx.store, token, new Date(ctx.clock.now()), (err) => {
              ctx.log.warn({ err }, 'token use not recorded');
            }),
          logRequest: (entry) => {
            ctx.log.info(entry, 'integration request');
          },
          logError: ({ requestId, err }) => {
            ctx.log.error({ requestId, err }, 'integration request failed');
          },
          logConnectionLimit: (entry) => {
            ctx.log.warn(entry, 'integrations connection limit reached');
          },
        });
      } catch (err) {
        ctx.log.error({ err, host, port }, 'integrations listener failed');
        return;
      }
      attempt = bind(app);
      await attempt;
      // A function, so the check is not narrowed by the one before the await.
      const aborted = (): boolean => signal.aborted;
      if (aborted()) await stop();
    },
    stop,
  };
}
