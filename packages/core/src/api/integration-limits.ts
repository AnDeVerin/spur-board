import { randomUUID } from 'node:crypto';
import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { renderHttpProblem, type Config } from '@spur-board/contracts';

/** The limits the buckets read; the remote agents listener maps its own limits onto them. */
type Limits = Pick<
  Config['integrations']['limits'],
  'integrationRequestsPerMinute' | 'integrationConcurrent' | 'sourceRequestsPerMinute'
>;
interface Clock {
  now(): number;
}

const MINUTE_MS = 60_000;
/** How long an over-cap socket may take to read its 429 before it is destroyed. */
const LINGER_MS = 1000;
/** Over-cap sockets kept open to read their 429; past this, one is dropped with no answer. */
const MAX_LINGERING = 64;

export interface IntegrationLimits {
  /** Charges a refused bearer to its source address: the seconds to wait when over, else null. */
  refused(source: string): number | null;
  /**
   * Takes a request slot of token `name` and charges its rate: the seconds to wait when it is
   * refused, else null. An admitted request must be released exactly once.
   */
  admit(name: string): number | null;
  release(name: string): void;
}

interface Bucket {
  level: number;
  at: number;
}

/** Token buckets per token name and per source address, and the requests in flight per token. */
export function createIntegrationLimits(limits: Limits, clock: Clock): IntegrationLimits {
  const tokens = new Map<string, Bucket>();
  const sources = new Map<string, Bucket>();
  const inFlight = new Map<string, number>();
  let sweptAt = clock.now();

  const levelAt = (bucket: Bucket, capacity: number, now: number) =>
    Math.min(capacity, bucket.level + (Math.max(0, now - bucket.at) * capacity) / MINUTE_MS);

  /** Drops buckets that have refilled, at most once a minute, so idle keys hold no memory. */
  function sweep(now: number): void {
    if (now - sweptAt < MINUTE_MS && now >= sweptAt) return;
    sweptAt = now;
    for (const [buckets, capacity] of [
      [tokens, limits.integrationRequestsPerMinute],
      [sources, limits.sourceRequestsPerMinute],
    ] as const)
      for (const [key, bucket] of buckets)
        if (levelAt(bucket, capacity, now) >= capacity) buckets.delete(key);
  }

  function take(buckets: Map<string, Bucket>, key: string, capacity: number): number | null {
    const now = clock.now();
    sweep(now);
    const existing = buckets.get(key);
    const level = existing === undefined ? capacity : levelAt(existing, capacity, now);
    if (level >= 1) {
      buckets.set(key, { level: level - 1, at: now });
      return null;
    }
    buckets.set(key, { level, at: now });
    return Math.max(1, Math.ceil(((1 - level) * MINUTE_MS) / capacity / 1000));
  }

  return {
    refused: (source) => take(sources, source, limits.sourceRequestsPerMinute),
    admit(name) {
      const running = inFlight.get(name) ?? 0;
      if (running >= limits.integrationConcurrent) return 1;
      const wait = take(tokens, name, limits.integrationRequestsPerMinute);
      if (wait !== null) return wait;
      inFlight.set(name, running + 1);
      return null;
    },
    release(name) {
      const running = (inFlight.get(name) ?? 0) - 1;
      if (running > 0) inFlight.set(name, running);
      else inFlight.delete(name);
    },
  };
}

/** Per request: whether its connection closed, and the key whose slot it holds. */
export interface RequestSlot {
  closed: boolean;
  key: string | undefined;
  /** The connection the request came on, once it holds a slot. */
  socket?: Socket;
}

export interface RequestSlots {
  /**
   * The slot state of a new request; call it before any await, so a client that goes away before
   * admission takes no slot.
   */
  track(response: ServerResponse): RequestSlot;
  /** Records an admitted request's slot of `key` on its connection. */
  hold(slot: RequestSlot, socket: Socket, key: string): void;
  /** Frees the request's slot once, whether it was answered or its client went away first. */
  release(slot: RequestSlot | undefined): void;
}

/**
 * Releases each admitted request's slot exactly once: from `onResponse`, the response's `close`
 * or the socket's `close`. A pipelined answer still queued behind another one emits neither
 * `finish` nor `close` when the connection goes away, so the socket's own `close` releases them;
 * one listener per socket, however many requests it carries.
 */
export function createRequestSlots(limiter: Pick<IntegrationLimits, 'release'>): RequestSlots {
  const open = new WeakMap<Socket, Set<RequestSlot>>();

  function release(slot: RequestSlot | undefined): void {
    if (slot?.key === undefined) return;
    limiter.release(slot.key);
    slot.key = undefined;
    if (slot.socket !== undefined) open.get(slot.socket)?.delete(slot);
  }

  return {
    track(response) {
      const slot: RequestSlot = { closed: false, key: undefined };
      response.once('close', () => {
        slot.closed = true;
        release(slot);
      });
      return slot;
    },
    hold(slot, socket, key) {
      let held = open.get(socket);
      if (held === undefined) {
        const created = new Set<RequestSlot>();
        held = created;
        open.set(socket, created);
        socket.once('close', () => {
          for (const entry of created) release(entry);
        });
      }
      held.add(slot);
      slot.key = key;
      slot.socket = socket;
    },
    release,
  };
}

/** The raw answer to a connection past the cap: it never reaches the HTTP parser or Fastify. */
function refusal(): string {
  const requestId = randomUUID();
  const body = JSON.stringify(renderHttpProblem({ code: 'rate_limited', requestId }).body);
  return [
    'HTTP/1.1 429 Too Many Requests',
    'Content-Type: application/problem+json; charset=utf-8',
    'Retry-After: 1',
    'Connection: close',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    `x-request-id: ${requestId}`,
    '',
    body,
  ].join('\r\n');
}

export interface ConnectionGate {
  /** Destroys every over-cap socket still reading its 429; `close()` does not see them. */
  destroyLingering(): void;
}

/**
 * Caps the open connections of `server`. Node's HTTP parser is its one `connection` listener;
 * the gate takes its place and hands it only the sockets within `max`. A socket past it gets a raw
 * 429 and is destroyed once closed or after `LINGER_MS`. `onRefused` reports the first refusal,
 * then at most once a minute, with the refusals since the last report.
 */
export function gateConnections(
  server: Server,
  options: {
    max: number;
    clock: Clock;
    onRefused?: (entry: { limit: number; refused: number }) => void;
  },
): ConnectionGate {
  const listeners = server.listeners('connection');
  const [parse] = listeners;
  if (listeners.length !== 1 || parse === undefined)
    throw new Error(`Expected one connection listener, found ${String(listeners.length)}.`);
  server.removeListener('connection', parse as (socket: Socket) => void);
  let open = 0;
  const lingering = new Set<Socket>();
  let reportedAt: number | undefined;
  let unreported = 0;

  function report(): void {
    unreported += 1;
    const now = options.clock.now();
    if (reportedAt !== undefined && now - reportedAt < MINUTE_MS && now >= reportedAt) return;
    reportedAt = now;
    const refused = unreported;
    unreported = 0;
    options.onRefused?.({ limit: options.max, refused });
  }

  function refuse(socket: Socket): void {
    report();
    socket.on('error', () => {
      // A client that resets while reading its 429 needs nothing more.
    });
    if (lingering.size >= MAX_LINGERING) {
      socket.destroy();
      return;
    }
    lingering.add(socket);
    // Not the socket idle timer, which a dribbling client could keep resetting.
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    timer.unref();
    socket.once('close', () => {
      clearTimeout(timer);
      lingering.delete(socket);
    });
    // Read and discard what the client sent, so the close is not a reset.
    socket.resume();
    socket.end(refusal());
  }

  server.on('connection', (socket: Socket) => {
    if (open >= options.max) {
      refuse(socket);
      return;
    }
    open += 1;
    socket.once('close', () => {
      open -= 1;
    });
    (parse as (this: Server, socket: Socket) => void).call(server, socket);
  });

  return {
    destroyLingering() {
      for (const socket of lingering) socket.destroy();
    },
  };
}
