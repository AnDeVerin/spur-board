// Reads Spur's live session list and resolves linked sessions that leave it.
import {
  SPUR_SOURCE_ID,
  AdapterError,
  apiBaseUrl,
  formatDurationExact,
  SESSION_HEALTH_STATES,
  SESSION_STATUSES,
  SPUR_REQUEST_TIMEOUT,
  fetchWithinBase,
  parseRingMarker,
  prRefSchema,
  sessionFactsSchema,
  sessionTransitionSchema,
  sourceCursorSchema,
  type Adapter,
  type Batch,
  type PollContext,
  type RedirectScope,
  type SessionFacts,
} from '@spur-board/contracts';
import { z } from 'zod';
import { classifyHttpFailure } from '../runner/http.ts';
import { parseWire } from '../runner/wire.ts';

/** The timeout of `GET sessions` and `GET sessions/<id>`. */
const REQUEST_TIMEOUT_MS = 5_000;
/** The timeout of one `GET sessions/transitions` page: Spur refreshes every session on each one. */
const TRANSITIONS_TIMEOUT_MS = 15_000;
/** The longest wait between two failed Spur polls, so Spur load episodes blind the board briefly. */
export const SPUR_MAX_BACKOFF_MS = 60_000;

/** Where a Spur request was when it failed: the path without its query, its page and its time. */
interface SpurRequestPlace {
  path: string;
  /** The 1-based transitions page; only on `sessions/transitions`. */
  page?: number | undefined;
  durationMs: number;
}

/** A failed Spur request with its place for logging. */
class SpurRequestError extends AdapterError {
  readonly path: string;
  declare readonly page?: number;
  readonly durationMs: number;

  constructor(
    kind: AdapterError['kind'],
    base: string,
    place: SpurRequestPlace,
    options: ConstructorParameters<typeof AdapterError>[2] = {},
  ) {
    // A blinding failure's message is the source's blind message and its item text, so it
    // carries no measured value: a new latency on each retry would re-raise the item.
    const blinds = kind === 'auth' || kind === 'config';
    const latency = blinds ? '' : ` after ${String(place.durationMs)} ms`;
    super(kind, `${base} on ${describePlace(place)}${latency}`, options);
    this.path = place.path;
    if (place.page !== undefined) this.page = place.page;
    this.durationMs = place.durationMs;
  }
}

function describePlace(place: { path: string; page?: number | undefined }): string {
  return place.page === undefined ? place.path : `${place.path} page ${String(place.page)}`;
}
const linksWire = z.array(z.object({ label: z.string().min(1), url: z.string() }));
const sessionLinkUrl = sessionFactsSchema.shape.links.valueType;
const sessionWire = z.object({
  id: z.string().min(1),
  project: z.string().min(1),
  branch: z.string().nullable().optional(),
  status: z.string().min(1),
  state: z.string().min(1),
  stopReason: z.string().nullable().optional(),
  rateLimitResetAt: z.iso.datetime().optional(),
  lastActivityAt: z.iso.datetime().nullable().optional(),
  slots: z.object({ links: linksWire.optional() }).optional(),
  queuedMessages: z.object({ messages: z.array(z.string()) }).optional(),
});
const transitionWire = z.object({
  cursor: z.string().min(1),
  sessionId: z.string().min(1),
  project: z.string().min(1),
  at: z.iso.datetime(),
  links: linksWire,
  kind: z.enum(['status', 'state']),
  from: z.string().min(1).nullable(),
  to: z.string().min(1),
  rateLimitResetAt: z.iso.datetime().optional(),
});
const transitionsWire = z.object({
  entries: z.array(transitionWire).max(1000),
  nextCursor: sourceCursorSchema,
  hasMore: z.boolean(),
});
const foreignCursorWire = z.object({ error: z.literal('Invalid or foreign transitions cursor') });
type SessionWire = z.output<typeof sessionWire>;

interface HealthObservation {
  stable: string;
  since: string;
  candidate?: { value: string; since: string };
}

export type SpurNotice =
  | { kind: 'unknown_state'; value: string }
  | { kind: 'unknown_status'; value: string }
  | { kind: 'restart'; previousInstanceId: string; instanceId: string };

export interface SpurAdapterOptions {
  /** The session source id, in `adapter.id` and every batch's `source`; `SPUR_SOURCE_ID` when omitted. */
  id?: string;
  baseUrl: string;
  intervalMs: number;
  flipSmoothingMs: number;
  now: () => number;
  fetch?: typeof fetch;
  /** Headers sent on every request, such as a provider's `Authorization`. */
  headers?: Readonly<Record<string, string>> | undefined;
  /**
   * Where a redirect of a source that sends a token may go (`sessionSourceRedirectScope`), so
   * its token never reaches another provider; without it requests follow redirects as plain
   * fetch does, as Spur's and an `auth: none` source's do.
   */
  redirectScope?: RedirectScope | undefined;
  /** Receives notes about slow successful requests, discarded session links and dropped sessions. */
  warn?: ((message: string) => void) | undefined;
  /**
   * Whether this source owns a session it reports; every session when omitted. A refused session
   * or feed entry is dropped with one warning per session id, and a requested refused session is
   * `not_found`.
   */
  accepts?: ((session: { id: string; project: string }) => boolean) | undefined;
  onNotice?: ((notice: SpurNotice) => void | Promise<void>) | undefined;
}

/** The board rings a session's queue still holds, sorted and deduped; other queued text is dropped. */
function queuedBoardRings(wire: SessionWire): { notification: number; ring: number }[] {
  const rings = new Map<string, { notification: number; ring: number }>();
  for (const message of wire.queuedMessages?.messages ?? []) {
    const parsed = parseRingMarker(message);
    if (parsed) rings.set(`${String(parsed.notification)}-${String(parsed.ring)}`, parsed);
  }
  return [...rings.values()].sort((a, b) => a.notification - b.notification || a.ring - b.ring);
}

/** A single Spur source. State is scoped to this adapter instance, never shared across daemons. */
export function createSpurAdapter(options: SpurAdapterOptions): Adapter {
  const id = options.id ?? SPUR_SOURCE_ID;
  const base = apiBaseUrl(options.baseUrl);
  const fetchImpl = options.fetch ?? fetch;
  const headers = options.headers ?? {};
  const headerInit: RequestInit =
    Object.keys(headers).length === 0 ? {} : { headers: { ...headers } };
  const scope = options.redirectScope;
  const send = (url: URL, init: RequestInit) =>
    scope === undefined ? fetchImpl(url, init) : fetchWithinBase(fetchImpl, scope, url, init);
  let health = new Map<string, HealthObservation>();
  let instanceId: string | undefined;
  const unknownHealthValues = new Set<string>();
  const unknownStatusValues = new Set<string>();
  const warnedLinks = new Set<string>();
  const warnedSessions = new Set<string>();
  const isKnownHealth = (value: string) => SESSION_HEALTH_STATES.some((state) => state === value);
  const isKnownStatus = (value: string) => SESSION_STATUSES.some((status) => status === value);

  interface SpurResponse {
    response: Response;
    body?: unknown;
    place: SpurRequestPlace;
  }

  /** The HTTP-status failure of a finished request, with its place. */
  function httpFailure({ response, place }: SpurResponse): SpurRequestError {
    const failure = classifyHttpFailure(
      { status: response.status, headers: response.headers },
      options.now(),
    );
    return new SpurRequestError(failure.kind, failure.message, place, {
      retryAt: failure.retryAt,
      cause: failure,
    });
  }

  async function request(
    path: string,
    signal: AbortSignal,
    timeoutMs: number,
    page?: number,
  ): Promise<SpurResponse> {
    if (signal.aborted) throw new Error('Spur poll aborted');
    const started = options.now();
    const placeName = path.split('?')[0] ?? path;
    const place = (): SpurRequestPlace => ({
      path: placeName,
      ...(page === undefined ? {} : { page }),
      durationMs: options.now() - started,
    });
    const controller = new AbortController();
    let timedOut = false;
    const callerAborted = () => signal.aborted;
    const didTimeOut = () => timedOut;
    const onAbort = () => {
      controller.abort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await send(new URL(path, base), {
        ...headerInit,
        signal: controller.signal,
      });
      if (!response.ok && response.status !== 410 && response.status !== 400)
        return { response, place: place() };
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (controller.signal.aborted) throw error;
        throw new SpurRequestError('transient', 'Invalid Spur response JSON', place(), {
          cause: error,
        });
      }
      const done = place();
      if (response.ok && done.durationMs > timeoutMs / 2)
        options.warn?.(
          `Slow Spur request: ${describePlace(done)} took ${String(done.durationMs)} ms of a ${String(timeoutMs)} ms timeout`,
        );
      return { response, body, place: done };
    } catch (error) {
      if (callerAborted()) throw new Error('Spur poll aborted', { cause: error });
      if (didTimeOut()) {
        const timedOutAt = place();
        const safePath =
          page !== undefined
            ? 'sessions/transitions'
            : path === 'sessions'
              ? path
              : 'sessions/<id>';
        const route = describePlace({ path: safePath, page });
        throw new SpurRequestError('transient', 'Spur request timed out', timedOutAt, {
          cause: error,
          sourceFailure: {
            code: SPUR_REQUEST_TIMEOUT,
            message: `${route} timed out after ${formatDurationExact(timedOutAt.durationMs)} (timeout ${formatDurationExact(timeoutMs)})`,
          },
        });
      }
      if (error instanceof AdapterError) throw error;
      throw new SpurRequestError('transient', 'Spur request failed', place(), { cause: error });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  function smooth(
    wire: SessionWire,
    observedAt: string,
    previous: HealthObservation | undefined,
  ): HealthObservation {
    // An unfamiliar state must suppress health flags immediately, even during smoothing.
    if (!isKnownHealth(wire.state)) {
      return {
        stable: wire.state,
        since: previous?.stable === wire.state ? previous.since : observedAt,
      };
    }
    if (previous === undefined) {
      return { stable: wire.state, since: observedAt };
    }
    if (wire.state === previous.stable) {
      return { stable: previous.stable, since: previous.since };
    }
    const candidate =
      previous.candidate?.value === wire.state
        ? previous.candidate
        : { value: wire.state, since: observedAt };
    if (Date.parse(observedAt) - Date.parse(candidate.since) >= options.flipSmoothingMs) {
      return { stable: wire.state, since: candidate.since };
    }
    return { ...previous, candidate };
  }

  function webLinks(sessionId: string, links: z.output<typeof linksWire>): SessionFacts['links'] {
    const kept: [string, string][] = [];
    for (const { label, url } of links) {
      const parsed = sessionLinkUrl.safeParse(url);
      if (parsed.success) {
        kept.push([label, parsed.data]);
        continue;
      }
      if (options.warn === undefined) continue;
      const key = JSON.stringify([sessionId, label]);
      if (warnedLinks.has(key)) continue;
      warnedLinks.add(key);
      options.warn(
        `Discarded invalid Spur web link ${JSON.stringify(label)} for session ${JSON.stringify(sessionId)}`,
      );
    }
    return Object.fromEntries(kept);
  }

  /** Whether this source owns the session; warns once per session id when it does not. */
  function owns(sessionId: string, project: string): boolean {
    if (options.accepts === undefined || options.accepts({ id: sessionId, project })) return true;
    if (!warnedSessions.has(sessionId)) {
      warnedSessions.add(sessionId);
      options.warn?.(
        `Dropped session ${JSON.stringify(sessionId)} of project ${JSON.stringify(project)} at session source ${id}`,
      );
    }
    return false;
  }

  function facts(
    wire: SessionWire,
    observedAt: string,
    state: HealthObservation,
    endReason: 'complete' | 'kill' | null,
  ): SessionFacts {
    const links = webLinks(wire.id, wire.slots?.links ?? []);
    const prUrl = links['pr'];
    let pr: SessionFacts['pr'] = null;
    if (prUrl !== undefined) {
      const url = new URL(prUrl);
      const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
      if (url.hostname === 'github.com' && match?.[1] && match[2] && match[3]) {
        const parsed = prRefSchema.safeParse({
          repo: `${match[1]}/${match[2]}`,
          number: Number(match[3]),
        });
        if (parsed.success) pr = parsed.data;
      }
    }
    const queuedRings = queuedBoardRings(wire);
    return sessionFactsSchema.parse({
      id: wire.id,
      spurProject: wire.project,
      branch: wire.branch ?? null,
      pr,
      links,
      lifecycle: wire.status,
      health: state.stable,
      healthSince: state.since,
      ...(wire.state === 'rate_limited' &&
      state.stable === 'rate_limited' &&
      wire.rateLimitResetAt !== undefined
        ? { rateLimitResetAt: wire.rateLimitResetAt }
        : {}),
      lastActivityAt: wire.lastActivityAt ?? null,
      endedAt: endReason === null ? null : observedAt,
      endReason,
      ...(wire.status === 'stopped' && wire.stopReason ? { stopReason: wire.stopReason } : {}),
      ...(queuedRings.length > 0 ? { queuedRings } : {}),
    });
  }

  /** A session provider's raw state for the ring hold; Spur's batch stays without it. */
  function reported(wire: SessionWire): { reportedState?: SessionFacts['health'] } {
    return id === SPUR_SOURCE_ID
      ? {}
      : { reportedState: sessionFactsSchema.shape.health.parse(wire.state) };
  }

  return {
    id,
    intervalMs: options.intervalMs,
    async poll(ctx: PollContext): Promise<Batch> {
      const observedAt = new Date(options.now()).toISOString();
      let cursor = ctx.cursor;
      const sessionTransitions: NonNullable<Batch['sessionTransitions']> = [];
      const positions = new Set<string>();
      for (let page = 0; page < 4; page++) {
        const query = new URLSearchParams({ limit: '1000', kinds: 'status,state' });
        if (cursor !== undefined) query.set('since', cursor);
        const transitions = await request(
          `sessions/transitions?${query.toString()}`,
          ctx.signal,
          TRANSITIONS_TIMEOUT_MS,
          page + 1,
        );
        const { response, body } = transitions;
        if (
          page === 0 &&
          cursor !== undefined &&
          response.status === 400 &&
          foreignCursorWire.safeParse(body).success
        ) {
          // A replacement stream cannot use the stored position. Bootstrap once; this failed
          // request consumes one of the four slots, and only a validated batch replaces it.
          cursor = undefined;
          continue;
        }
        if (response.status === 410) {
          cursor = parseWire(
            z.object({ latestCursor: sourceCursorSchema }),
            body,
            'Invalid Spur expired cursor',
          ).latestCursor;
          sessionTransitions.length = 0;
          break;
        }
        if (!response.ok) throw httpFailure(transitions);
        const feed = parseWire(transitionsWire, body, 'Invalid Spur transitions');
        for (const entry of feed.entries) {
          if (positions.has(entry.cursor) || entry.cursor === cursor)
            throw new AdapterError('transient', 'Repeated Spur transition position');
          positions.add(entry.cursor);
          if (!owns(entry.sessionId, entry.project)) continue;
          sessionTransitions.push(
            sessionTransitionSchema.parse({
              position: entry.cursor,
              session: entry.sessionId,
              spurProject: entry.project,
              at: entry.at,
              links: webLinks(entry.sessionId, entry.links),
              dimension: entry.kind === 'status' ? 'lifecycle' : 'health',
              from: entry.from,
              to: entry.to,
              ...(entry.rateLimitResetAt === undefined
                ? {}
                : { rateLimitResetAt: entry.rateLimitResetAt }),
            }),
          );
        }
        if (feed.hasMore && (feed.nextCursor === cursor || feed.entries.length === 0))
          throw new AdapterError('transient', 'Spur transitions made no progress');
        cursor = feed.nextCursor;
        if (!feed.hasMore) break;
      }
      const list = await request('sessions', ctx.signal, REQUEST_TIMEOUT_MS);
      const { response: listResponse, body: listBody } = list;
      if (!listResponse.ok) throw httpFailure(list);
      const listed: SessionWire[] = [];
      const refused = new Set<string>();
      for (const wire of parseWire(z.array(sessionWire), listBody, 'Invalid Spur response')) {
        if (owns(wire.id, wire.project)) listed.push(wire);
        else refused.add(wire.id);
      }
      const byId = new Map(listed.map((wire) => [wire.id, wire]));
      const detail = new Map<string, SessionWire | null>();
      for (const ref of ctx.observe.sessions) {
        if (byId.has(ref.id) || refused.has(ref.id)) continue;
        const read = await request(
          `sessions/${encodeURIComponent(ref.id)}`,
          ctx.signal,
          REQUEST_TIMEOUT_MS,
        );
        const { response, body } = read;
        if (response.status === 404) {
          detail.set(ref.id, null);
          continue;
        }
        if (!response.ok) throw httpFailure(read);
        const wire = parseWire(sessionWire, body, 'Invalid Spur response');
        if (wire.id !== ref.id) {
          throw new AdapterError('transient', 'Unresolved Spur session detail');
        }
        detail.set(ref.id, owns(wire.id, wire.project) ? wire : null);
      }
      if (ctx.signal.aborted) throw new Error('Spur poll aborted');
      const newInstanceId = listResponse.headers.get('x-spur-lifecycle-instance-id') ?? undefined;
      const restartNotice: SpurNotice | undefined =
        instanceId !== undefined && newInstanceId !== undefined && newInstanceId !== instanceId
          ? { kind: 'restart', previousInstanceId: instanceId, instanceId: newInstanceId }
          : undefined;
      const previous = restartNotice
        ? new Map(
            [...health].map(([id, observation]) => [
              id,
              { stable: observation.stable, since: observation.since },
            ]),
          )
        : health;
      const next = new Map<string, HealthObservation>();
      const items: Batch['items'] = [];
      for (const wire of listed) {
        const state = smooth(wire, observedAt, previous.get(wire.id));
        next.set(wire.id, state);
        items.push({
          kind: 'session',
          facts: facts(wire, observedAt, state, null),
          ...reported(wire),
        });
      }
      for (const wire of detail.values()) {
        if (wire === null) continue;
        const state = smooth(wire, observedAt, previous.get(wire.id));
        const endReason =
          wire.status === 'completed' ? 'complete' : wire.status === 'killed' ? 'kill' : null;
        if (endReason === null) next.set(wire.id, state);
        items.push({
          kind: 'session',
          facts: facts(wire, observedAt, state, endReason),
          ...reported(wire),
        });
      }
      // A requested session is ok only when an accepted list entry or detail answer carries it.
      const entities: Batch['entities'] = ctx.observe.sessions.map((ref) => ({
        ref,
        status: byId.has(ref.id) || (detail.get(ref.id) ?? null) !== null ? 'ok' : 'not_found',
      }));
      const batch: Batch = {
        source: id,
        observedAt,
        complete: true,
        items,
        entities,
        sessionTransitions,
        ...(cursor === undefined ? {} : { cursor }),
      };
      if (restartNotice) await options.onNotice?.(restartNotice);
      for (const wire of [...listed, ...detail.values()]) {
        if (wire === null) continue;
        if (!isKnownHealth(wire.state) && !unknownHealthValues.has(wire.state)) {
          await options.onNotice?.({ kind: 'unknown_state', value: wire.state });
          unknownHealthValues.add(wire.state);
        }
        if (!isKnownStatus(wire.status) && !unknownStatusValues.has(wire.status)) {
          await options.onNotice?.({ kind: 'unknown_status', value: wire.status });
          unknownStatusValues.add(wire.status);
        }
      }
      health = next;
      instanceId = newInstanceId;
      return batch;
    },
  };
}
