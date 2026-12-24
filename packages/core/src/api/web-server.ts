import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { BOARD_VERSION_HEADER, resolveWebOrigin } from '@spur-board/contracts';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import { CommandError } from '../app/commands.ts';
import { withVia } from '../app/board-utils.ts';
import { dispatchOperation } from '../app/operations.ts';
import { createOpsRoute, installOperationErrors } from './ops-route.ts';
import type { ApiOptions } from './server.ts';
import { createEventHub, installEventStream } from './sse.ts';

/**
 * The task panel's turn writes take and close a turn or end its wait; the operator caller would
 * otherwise get a fresh key per request, so a keyless retry could take or close a turn again or
 * end a later wait. The same goes for the review writes: a keyless retry could cancel a later
 * round or queue one more.
 */
const KEYED_WEB_WRITES = new Set([
  'inbox.ack',
  'task.submit',
  'task.return',
  'task.wait',
  'review.take',
  'review.round',
]);

export interface WebOptions extends Pick<
  ApiOptions,
  | 'store'
  | 'config'
  | 'clock'
  | 'registry'
  | 'ready'
  | 'stopping'
  | 'runOperation'
  | 'afterOperation'
  | 'firstPollDone'
  | 'logError'
  | 'instance'
  // Absent: no `x-board-version` header and no `board-version` meta in the page.
  | 'productVersion'
> {
  readonly webRoot: string | URL;
  /** Called when an event stream poll or status read fails; the next round retries. */
  readonly logStreamError?: (entry: { err: unknown; step: 'poll' | 'status' }) => void;
  readonly logRequest: (entry: {
    requestId: string;
    method: string;
    path: string;
    status: number;
    via: 'web';
    forwardedFor?: string;
    userAgent?: string;
  }) => void;
}

const mime: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json',
};
// The favicon, app icons and manifest the web build emits at fixed root names
// (`packages/web/build/app-icons.ts`); `scripts/package.ts` lists the same names.
const APP_FILES: ReadonlySet<string> = new Set([
  '/manifest.webmanifest',
  '/favicon.svg',
  '/favicon-32.png',
  '/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
]);

/** The API routes live under `/v1`; every other path is the page or a shipped file. */
function inApiNamespace(path: string): boolean {
  return path === '/v1' || path.startsWith('/v1/');
}

// A home-screen app or a link from another site opens the page as a cross-site top-level
// navigation. Only an origin-form GET or HEAD outside `/v1` passes: find-my-way strips the
// scheme and host of an absolute-form target before routing, so that form is never a page.
function isPageNavigation(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (request.headers['sec-fetch-mode'] !== 'navigate') return false;
  if (request.headers['sec-fetch-dest'] !== 'document') return false;
  const rawPath = request.raw.url?.split('?', 1)[0] ?? '';
  if (!rawPath.startsWith('/')) return false;
  try {
    return !inApiNamespace(decodeURIComponent(rawPath));
  } catch {
    return false;
  }
}

async function loadFiles(root: string | URL): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function walk(dir: string | URL, prefix: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path =
        typeof dir === 'string'
          ? join(dir, entry.name)
          : new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      const key = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path, key);
      else if (entry.isFile()) files.set(key, await readFile(path));
    }
  }
  try {
    await walk(root, '');
  } catch (err) {
    if (!(
      err instanceof Error &&
      'code' in err &&
      (err.code === 'ENOENT' || err.code === 'ENOTDIR')
    ))
      throw err;
    files.clear();
  }
  return files;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Names the daemon version in the page right after its first `<head>` tag; no `<head>`, no change. */
function stampVersion(index: Buffer, version: string): Buffer {
  const html = index.toString('utf8');
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head === null) return index;
  const end = head.index + head[0].length;
  return Buffer.from(
    `${html.slice(0, end)}<meta name="board-version" content="${escapeHtml(version)}">${html.slice(end)}`,
  );
}

/** Independent browser transport; the caller owns listening and shutdown. */
export async function createWebServer(options: WebOptions): Promise<FastifyInstance> {
  const files = await loadFiles(options.webRoot);
  const { productVersion } = options;
  const index = files.get('/index.html');
  if (productVersion !== undefined && index !== undefined)
    files.set('/index.html', stampVersion(index, productVersion));
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    trustProxy: false,
    frameworkErrors(error, request, reply) {
      // Router failures skip route hooks, including response listeners.
      secure(reply);
      reply.raw.once('finish', () => {
        audit(request, reply);
      });
      try {
        guard(request, reply);
      } catch (err) {
        errorHandler(err, request, reply);
        return;
      }
      errorHandler(
        error.code === 'FST_ERR_MAX_PARAM_LENGTH'
          ? new CommandError('usage', 'Use a shorter web path.')
          : error,
        request,
        reply,
      );
    },
  });
  const errorHandler = installOperationErrors(app, options);
  function resolvedOrigin(): string | undefined {
    const address = app.server.address();
    return resolveWebOrigin(
      options.config.web,
      address !== null && typeof address === 'object' ? address.port : undefined,
    );
  }
  function guard(request: FastifyRequest, reply: FastifyReply): void {
    reply.header('x-request-id', request.id);
    const origin = resolvedOrigin();
    if (origin === undefined || request.headers.host !== new URL(origin).host)
      throw new CommandError('forbidden', 'Use the configured web host.');
    if (request.headers['sec-fetch-site'] === 'cross-site' && !isPageNavigation(request))
      throw new CommandError('forbidden', 'Cross-site requests are not accepted.');
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin !== origin)
      throw new CommandError('forbidden', 'Use the configured web origin.');
    if (
      request.method === 'POST' &&
      request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
    )
      throw new CommandError('forbidden', 'Use application/json.');
    const rawPath = request.raw.url?.split('?', 1)[0] ?? '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      throw new CommandError('not_found', 'Invalid web path.');
    }
    if (decoded.split(/[\\/]/).some((part) => part === '..' || part === '.'))
      throw new CommandError('not_found', 'Invalid web path.');
  }
  function secure(reply: FastifyReply): void {
    reply.header('content-security-policy', "default-src 'self'; frame-ancestors 'none'");
    reply.header('x-frame-options', 'DENY');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    // The page compares it with its own `board-version` meta to see an update.
    if (productVersion !== undefined) reply.header(BOARD_VERSION_HEADER, productVersion);
  }
  // An aborted event stream never reaches `onResponse`; its close listener audits it instead.
  const audited = new WeakSet<FastifyRequest>();
  function audit(request: FastifyRequest, reply: FastifyReply): void {
    if (audited.has(request)) return;
    audited.add(request);
    const forwardedFor = request.headers['x-forwarded-for'];
    const userAgent = request.headers['user-agent'];
    options.logRequest({
      requestId: request.id,
      method: request.method,
      path: request.url.split('?', 1)[0] ?? '/',
      status: reply.statusCode,
      via: 'web',
      ...(typeof forwardedFor === 'string' ? { forwardedFor } : {}),
      ...(userAgent === undefined ? {} : { userAgent }),
    });
  }
  app.addHook('onRequest', async (request, reply) => {
    guard(request, reply);
  });
  app.addHook('onSend', async (_request, reply) => {
    secure(reply);
  });
  app.addHook('onResponse', (request, reply, done) => {
    audit(request, reply);
    done();
  });
  createOpsRoute(app, {
    ...options,
    identify: () => Promise.resolve({ actor: 'operator' }),
    allow: (operation) => operation.web !== null,
    requireKey: (operation) => KEYED_WEB_WRITES.has(operation.id),
    runOperation: (id, input, run) =>
      withVia('web', () =>
        options.runOperation === undefined ? run() : options.runOperation(id, input, run),
      ),
  });
  app.get('/v1/health', async () => {
    if (!options.ready())
      throw new CommandError(
        options.stopping?.() === true ? 'stopping' : 'starting',
        'Wait until the daemon is ready.',
      );
    if (options.firstPollDone === undefined)
      throw new CommandError('not_found', 'Health is unavailable.');
    return { firstPollDone: await options.firstPollDone() };
  });
  const hub = createEventHub({
    db: options.store.db,
    config: options.config,
    instance: options.instance ?? randomUUID(),
    readStatus: (caller) =>
      dispatchOperation(options, 'status.get', {}, caller) as ReturnType<
        Parameters<typeof createEventHub>[0]['readStatus']
      >,
    onError: options.logStreamError,
  });
  installEventStream(app, {
    hub,
    ready: options.ready,
    stopping: options.stopping,
    origin: resolvedOrigin,
    audit,
  });
  // Runs before the server closes: open streams would otherwise hold `close` open.
  app.addHook('preClose', () => hub.close());
  app.setNotFoundHandler(async (request, reply) => {
    const path = request.url.split('?', 1)[0] ?? '/';
    if ((request.method !== 'GET' && request.method !== 'HEAD') || inApiNamespace(path))
      throw new CommandError('not_found', 'This web route is not available.');
    const key = path === '/' ? '/index.html' : path;
    const file =
      key === '/index.html' || APP_FILES.has(key) || path.startsWith('/assets/')
        ? files.get(key)
        : undefined;
    const fallback = extname(path) === '' ? files.get('/index.html') : undefined;
    if (file === undefined && fallback === undefined) {
      if (!files.has('/index.html'))
        return reply
          .code(503)
          .type('text/html')
          .send('UI is not built: run `pnpm --filter @spur-board/web build`');
      throw new CommandError('not_found', 'This web asset is not available.');
    }
    const index = key === '/index.html' || file === undefined;
    reply.header(
      'cache-control',
      index
        ? 'no-cache'
        : path.startsWith('/assets/') && /[.-][a-z0-9_-]{8,}\.[^.]+$/i.test(key)
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
    );
    return reply
      .type(index ? 'text/html; charset=utf-8' : (mime[extname(key)] ?? 'application/octet-stream'))
      .send(request.method === 'HEAD' ? undefined : (file ?? fallback));
  });
  return app;
}
