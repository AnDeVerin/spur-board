import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { SessionSourceAuthError, SpurRejectedError } from '@spur-board/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createSpurPort } from '../src/spur-port.ts';
import { createSessionSendPort } from '../src/spur-port.ts';

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  contentType: string | undefined;
  body: string;
}

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

async function fakeSpur(
  reply: (res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: Recorded[]; headers: IncomingHttpHeaders[] }> {
  const requests: Recorded[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    headers.push(req.headers);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      reply(res);
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${String(port)}`, requests, headers };
}

function json(status: number, value: unknown): (res: ServerResponse) => void {
  return (res) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(value));
  };
}

describe('spur send port', () => {
  it('posts the message to the encoded session path and resolves on 200', async () => {
    const spur = await fakeSpur(json(200, { id: 'sess/1' }));
    await createSpurPort({ baseUrl: spur.baseUrl }).send('sess/1', 'ping');
    expect(spur.requests).toEqual([
      {
        method: 'POST',
        url: '/sessions/sess%2F1/send',
        contentType: 'application/json',
        body: '{"message":"ping"}',
      },
    ]);
  });

  it('sends through an injected fetch instead of the global one', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const port = createSpurPort({
      // The host is refused by the network guard, so only the injected fetch can answer.
      baseUrl: 'http://spur.test.invalid',
      fetch: (input, init) => {
        calls.push({
          url: input instanceof Request ? input.url : input.toString(),
          body: init?.body,
        });
        return Promise.resolve(Response.json({}));
      },
    });
    await port.send('worker-1', 'ping');
    expect(calls).toEqual([
      { url: 'http://spur.test.invalid/sessions/worker-1/send', body: '{"message":"ping"}' },
    ]);
  });

  it('keeps a path prefix in the base URL', async () => {
    const spur = await fakeSpur(json(200, {}));
    await createSpurPort({ baseUrl: `${spur.baseUrl}/spur/` }).send('worker-1', 'ping');
    expect(spur.requests.map((request) => request.url)).toEqual(['/spur/sessions/worker-1/send']);
  });

  it('rejects a 404 with the status and the Spur error', async () => {
    const spur = await fakeSpur(json(404, { error: 'Session not found: x' }));
    const sent = createSpurPort({ baseUrl: spur.baseUrl }).send('x', 'ping');
    await expect(sent).rejects.toThrow('Spur send failed with HTTP 404: Session not found: x');
  });

  it.each([400, 403, 404, 410, 422])(
    'rejects a permanent HTTP %i as SpurRejectedError',
    async (status) => {
      const spur = await fakeSpur(json(status, { error: 'x' }));
      const sent = createSpurPort({ baseUrl: spur.baseUrl }).send('x', 'ping');
      await expect(sent).rejects.toBeInstanceOf(SpurRejectedError);
      await expect(sent).rejects.toThrow(`Spur send failed with HTTP ${String(status)}: x`);
    },
  );

  it.each([408, 409, 425, 429, 500, 503])(
    'keeps a retryable HTTP %i as a plain error',
    async (status) => {
      const spur = await fakeSpur(json(status, { error: 'x' }));
      const sent = createSpurPort({ baseUrl: spur.baseUrl }).send('x', 'ping');
      await expect(sent).rejects.not.toBeInstanceOf(SpurRejectedError);
      await expect(sent).rejects.toThrow(`Spur send failed with HTTP ${String(status)}: x`);
    },
  );

  it('rejects a non-JSON error with the status only', async () => {
    const spur = await fakeSpur((res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    const sent = createSpurPort({ baseUrl: spur.baseUrl }).send('x', 'ping');
    await expect(sent).rejects.toThrow(/^Spur send failed with HTTP 500$/);
  });

  it('cuts a long Spur error to 200 characters', async () => {
    const spur = await fakeSpur(json(400, { error: 'x'.repeat(300) }));
    const error = await createSpurPort({ baseUrl: spur.baseUrl })
      .send('x', 'ping')
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('HTTP 400');
    expect(message).toContain('x'.repeat(200));
    expect(message).not.toContain('x'.repeat(201));
  });

  it('rejects when the Spur API is unreachable', async () => {
    const spur = await fakeSpur(json(200, {}));
    const closed = servers.pop();
    await new Promise((resolve) => closed?.close(resolve));
    const sent = createSpurPort({ baseUrl: spur.baseUrl }).send('x', 'ping');
    await expect(sent).rejects.toThrow('Spur API unreachable');
  });

  it('rejects a send that gets no answer within its deadline', async () => {
    const spur = await fakeSpur(() => undefined);
    const started = Date.now();
    const sent = createSpurPort({ baseUrl: spur.baseUrl, timeoutMs: 200 }).send('x', 'held');
    await expect(sent).rejects.toThrow('Spur send timed out');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('session send port', () => {
  const adapters = (baseUrl: string) => ({
    adapters: {
      spur: { baseUrl, intervalMs: 15_000 },
      sessionSources: [],
      github: { intervalMs: 60_000 },
      githubIssues: { intervalMs: 120_000 },
      jira: { intervalMs: 120_000 },
    },
  });

  it("posts to the session source's own address with the encoded session path", async () => {
    const spur = await fakeSpur(json(200, { id: 'sess/1' }));
    await createSessionSendPort(adapters(spur.baseUrl)).send('sess/1', 'ping', 'spur', 'k');
    expect(spur.requests.map((request) => request.url)).toEqual(['/sessions/sess%2F1/send']);
  });

  it('rejects a session source the config does not name, with no request', async () => {
    const spur = await fakeSpur(json(200, {}));
    await expect(
      createSessionSendPort(adapters(spur.baseUrl)).send('sess-1', 'ping', 'other', 'k'),
    ).rejects.toThrow('Unknown session source other');
    expect(spur.requests).toEqual([]);
  });

  it('names an unreachable session provider in its error, not Spur', async () => {
    const provider = await fakeSpur(json(200, {}));
    const closed = servers.pop();
    await new Promise((resolve) => closed?.close(resolve));
    const config = adapters('http://127.0.0.1:4310');
    const withProvider = {
      adapters: {
        ...config.adapters,
        sessionSources: [
          {
            name: 'provider',
            baseUrl: provider.baseUrl,
            idPrefix: 'prov-',
            intervalMs: 15_000,
            auth: 'token' as const,
            allowPlainHttp: false,
          },
        ],
      },
    };
    await expect(
      createSessionSendPort(withProvider, { SESSION_SOURCE_TOKEN_PROVIDER: 'p'.repeat(32) }).send(
        'prov-1',
        'ping',
        'sessions:provider',
        'doorbell:1:prov-1:1',
      ),
    ).rejects.toThrow(/^session provider provider API unreachable$/);
  });

  describe('session provider token and key', () => {
    const tokenA = 'a'.repeat(32);
    const tokenB = 'b'.repeat(32);
    const config = {
      adapters: {
        ...adapters('http://127.0.0.1:4310').adapters,
        sessionSources: [
          {
            name: 'provider',
            baseUrl: 'http://127.0.0.1:4410',
            idPrefix: 'prov-',
            intervalMs: 15_000,
            auth: 'token' as const,
            allowPlainHttp: false,
          },
          {
            name: 'far-away',
            baseUrl: 'http://127.0.0.1:4411',
            idPrefix: 'far-',
            intervalMs: 15_000,
            auth: 'token' as const,
            allowPlainHttp: false,
          },
        ],
      },
    };
    const secrets = {
      SESSION_SOURCE_TOKEN_PROVIDER: tokenA,
      SESSION_SOURCE_TOKEN_FAR_AWAY: tokenB,
    };
    const recording = (status = 200, body: unknown = { id: 'x' }) => {
      const calls: { url: string; headers: Headers; redirect: RequestRedirect | undefined }[] = [];
      const fetcher: typeof fetch = (input, init) => {
        calls.push({
          url: input instanceof Request ? input.url : String(input),
          headers: new Headers(init?.headers),
          redirect: init?.redirect,
        });
        return Promise.resolve(Response.json(body, { status }));
      };
      return { calls, fetcher };
    };

    it('sends a provider its own Bearer and the Board-scoped key, and Spur neither', async () => {
      const { calls, fetcher } = recording();
      const port = createSessionSendPort(config, secrets, {
        fetch: fetcher,
        boardId: () => Promise.resolve('b0a2d1'),
        productVersion: '1.2.3',
      });
      await port.send('prov-1', 'ping', 'sessions:provider', 'doorbell:1:prov-1:1');
      await port.send('far-1', 'ping', 'sessions:far-away', 'doorbell:2:far-1:1');
      await port.send('worker-1', 'ping', 'spur', 'doorbell:3:worker-1:1');
      expect(
        calls.map(({ url, headers, redirect }) => [
          new URL(url).port,
          headers.get('authorization'),
          headers.get('idempotency-key'),
          headers.get('x-board-version'),
          redirect,
        ]),
      ).toEqual([
        ['4410', `Bearer ${tokenA}`, 'b0a2d1:doorbell:1:prov-1:1', '1.2.3', 'manual'],
        ['4411', `Bearer ${tokenB}`, 'b0a2d1:doorbell:2:far-1:1', '1.2.3', 'manual'],
        ['4310', null, null, null, undefined],
      ]);
    });

    it('sends a 307 target on another loopback server nothing, token and version included', async () => {
      const other = await fakeSpur(json(200, { id: 'prov-1' }));
      const own = await fakeSpur((res) => {
        res.writeHead(307, { Location: `${other.baseUrl}/sessions/prov-1/send` }).end();
      });
      const redirected = {
        adapters: {
          ...config.adapters,
          sessionSources: config.adapters.sessionSources.map((entry) => ({
            ...entry,
            baseUrl: entry.name === 'provider' ? own.baseUrl : entry.baseUrl,
          })),
        },
      };
      // The global fetch, which follows redirects unless the port tells it not to.
      const port = createSessionSendPort(redirected, secrets, { productVersion: '1.2.3' });
      await expect(port.send('prov-1', 'ping', 'sessions:provider', 'k')).rejects.toThrow(
        'redirect not followed',
      );
      expect(other.requests).toEqual([]);
      expect(own.headers).toMatchObject([
        { authorization: `Bearer ${tokenA}`, 'x-board-version': '1.2.3' },
      ]);
    });

    it.each([401, 403])(
      'retries a provider %i as a token refusal and keeps a Spur 401 final',
      async (status) => {
        const { fetcher } = recording(status, { error: 'Unauthorized' });
        const port = createSessionSendPort(config, secrets, { fetch: fetcher });
        const error: unknown = await port
          .send('prov-1', 'ping', 'sessions:provider', 'k')
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(SessionSourceAuthError);
        expect(error).not.toBeInstanceOf(SpurRejectedError);
        expect((error as Error).message).toBe(
          `session provider provider send failed with HTTP ${String(status)}: Unauthorized`,
        );
        await expect(port.send('worker-1', 'ping', 'spur', 'k')).rejects.toBeInstanceOf(
          SpurRejectedError,
        );
      },
    );

    it('counts a 303 to a receipt that answers 200 as sent, with one POST', async () => {
      const methods: string[] = [];
      const fetcher: typeof fetch = (_input, init) => {
        methods.push(init?.method ?? 'GET');
        return Promise.resolve(
          methods.length === 1
            ? new Response(null, { status: 303, headers: { Location: '/receipts/1' } })
            : Response.json({ id: 'prov-1' }),
        );
      };
      await createSessionSendPort(config, secrets, { fetch: fetcher }).send(
        'prov-1',
        'ping',
        'sessions:provider',
        'k',
      );
      expect(methods).toEqual(['POST', 'GET']);
    });

    it('lets an auth none provider redirect a send outside its base as fetch does', async () => {
      const spur = await fakeSpur((res) => {
        res.statusCode = 200;
        res.end('{}');
      });
      const seen: string[] = [];
      const server = servers.at(-1);
      server?.removeAllListeners('request');
      server?.on('request', (req: IncomingMessage, res: ServerResponse) => {
        seen.push(`${req.method ?? ''} ${req.url ?? ''}`);
        if (req.method === 'POST') res.writeHead(303, { Location: '/receipts/1' }).end();
        else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"prov-1"}');
      });
      const open = {
        adapters: {
          ...config.adapters,
          sessionSources: [
            {
              ...config.adapters.sessionSources[0],
              name: 'provider',
              idPrefix: 'prov-',
              baseUrl: `${spur.baseUrl}/api`,
              intervalMs: 15_000,
              auth: 'none' as const,
              allowPlainHttp: false,
            },
          ],
        },
      };
      await createSessionSendPort(open).send('prov-1', 'ping', 'sessions:provider', 'k');
      expect(seen).toEqual(['POST /api/sessions/prov-1/send', 'GET /receipts/1']);
    });

    it('keeps a 403 from a provider with auth none final', async () => {
      const { fetcher } = recording(403, { error: 'Delivery forbidden' });
      const open = {
        adapters: {
          ...config.adapters,
          sessionSources: config.adapters.sessionSources.map((entry) => ({
            ...entry,
            auth: 'none' as const,
          })),
        },
      };
      const error: unknown = await createSessionSendPort(open, {}, { fetch: fetcher })
        .send('prov-1', 'ping', 'sessions:provider', 'k')
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SpurRejectedError);
      expect(error).not.toBeInstanceOf(SessionSourceAuthError);
    });

    it('keeps an echoed token out of the error text', async () => {
      const { fetcher } = recording(500, { error: `bad token ${tokenA}` });
      const port = createSessionSendPort(config, secrets, { fetch: fetcher });
      const error: unknown = await port
        .send('prov-1', 'ping', 'sessions:provider', 'k')
        .catch((caught: unknown) => caught);
      if (!(error instanceof Error)) throw new Error('expected a rejection');
      expect(error.message).toBe(
        'session provider provider send failed with HTTP 500: bad token [Redacted]',
      );
      expect(error.message).not.toContain(tokenA);
    });

    it('keeps the board release in the error text and still redacts the token', async () => {
      const { fetcher } = recording(500, { error: `needs board 1.2.3, token ${tokenA}` });
      const port = createSessionSendPort(config, secrets, {
        fetch: fetcher,
        productVersion: '1.2.3',
      });
      const error: unknown = await port
        .send('prov-1', 'ping', 'sessions:provider', 'k')
        .catch((caught: unknown) => caught);
      if (!(error instanceof Error)) throw new Error('expected a rejection');
      expect(error.message).toBe(
        'session provider provider send failed with HTTP 500: needs board 1.2.3, token [Redacted]',
      );
    });

    it('keeps an echoed token that straddles the error text limit out of it', async () => {
      const token = 'echo-test-token-one-two-three-four';
      const { fetcher } = recording(500, { error: `${'e'.repeat(190)}${token} tail` });
      const port = createSessionSendPort(
        config,
        { ...secrets, SESSION_SOURCE_TOKEN_PROVIDER: token },
        { fetch: fetcher },
      );
      const error: unknown = await port
        .send('prov-1', 'ping', 'sessions:provider', 'k')
        .catch((caught: unknown) => caught);
      if (!(error instanceof Error)) throw new Error('expected a rejection');
      expect(error.message).toContain('[Redacted]');
      for (let at = 0; at + 8 <= token.length; at++)
        expect(error.message).not.toContain(token.slice(at, at + 8));
    });

    it('sends nothing to a provider without its token', async () => {
      const { calls, fetcher } = recording();
      const port = createSessionSendPort(
        config,
        { SESSION_SOURCE_TOKEN_PROVIDER: tokenA },
        {
          fetch: fetcher,
        },
      );
      const error: unknown = await port
        .send('far-1', 'ping', 'sessions:far-away', 'k')
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SessionSourceAuthError);
      expect((error as Error).message).toBe(
        'session provider far-away send not made: SESSION_SOURCE_TOKEN_FAR_AWAY is not set in secrets.env',
      );
      expect(calls).toEqual([]);
    });
  });
});
