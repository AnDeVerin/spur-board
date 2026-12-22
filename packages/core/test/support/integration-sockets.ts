import http, { type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';

// Real sockets against a bound integration listener. `fetch` replaces a custom Host with the URL's,
// so Host checks go through `http.request` with `agent: false`.

const sockets: net.Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
});

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Target {
  host: string;
  port: number;
}

/** The address and port the app is bound to. */
export function targetOf(app: FastifyInstance): Target {
  const address = app.server.address();
  if (address === null || typeof address !== 'object') throw new Error('not bound');
  return { host: address.address, port: address.port };
}

/** One request on its own connection; `abort` destroys that connection. */
export function send(
  target: Target,
  options: { path?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
): { answer: Promise<Answer>; abort: () => void } {
  const body = options.body ?? '{"input":{}}';
  let abort = () => {};
  const answer = new Promise<Answer>((resolve, reject) => {
    const request = http.request(
      {
        host: target.host,
        port: target.port,
        method: 'POST',
        path: options.path ?? '/v1/ops/status.get',
        agent: false,
        headers: {
          host: `${target.host}:${String(target.port)}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          ...options.headers,
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    abort = () => request.destroy();
    request.end(body);
  });
  return { answer, abort };
}

/** A raw connection: what it wrote is sent at once, and `read` settles when the server closes it. */
export function connect(
  target: Target,
  write?: string,
): { socket: net.Socket; read: Promise<{ text: string; error?: Error; at: number }> } {
  const socket = net.connect(target.port, target.host);
  sockets.push(socket);
  if (write !== undefined) socket.write(write);
  let text = '';
  let error: Error | undefined;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => (text += chunk));
  socket.on('error', (err) => (error = err));
  const read = new Promise<{ text: string; error?: Error; at: number }>((resolve) => {
    socket.on('close', () => {
      resolve({ text, ...(error === undefined ? {} : { error }), at: Date.now() });
    });
  });
  return { socket, read };
}

/** Counts the server's sockets as they open and close, over-cap ones included. */
export function watchSockets(app: FastifyInstance): { opened: () => number; closed: () => number } {
  let opened = 0;
  let closed = 0;
  app.server.on('connection', (socket: net.Socket) => {
    opened += 1;
    socket.once('close', () => (closed += 1));
  });
  return { opened: () => opened, closed: () => closed };
}

/** The head and the JSON body of a raw HTTP answer. */
export function splitAnswer(text: string): { head: string; body: unknown } {
  const [head = '', body = ''] = text.split('\r\n\r\n');
  return { head: head.toLowerCase(), body: JSON.parse(body) as unknown };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
