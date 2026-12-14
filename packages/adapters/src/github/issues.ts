import {
  AdapterError,
  type Adapter,
  type Batch,
  type Config,
  type PollContext,
  type TicketComments,
  type TicketEntityRef,
  type TicketFacts,
} from '@spur-board/contracts';
import { z } from 'zod';
import { classifyHttpFailure, withTimeout } from '../runner/http.ts';
import { parseWire } from '../runner/wire.ts';
import { issueCommentGate, readNewestComment } from './issueComments.ts';

type Tracker = Extract<Config['projects'][number]['tracker'], { type: 'github-issues' }>;

export interface GithubIssuesOptions {
  id: string;
  tracker: Tracker;
  token: string;
  intervalMs: number;
  now: () => number;
  fetch?: typeof fetch;
}

class GithubIssuesHttpError extends AdapterError {
  readonly status: number;
  /** A 422 whose validation errors name `assignee`; the body itself is never kept. */
  readonly rejectsAssignee: boolean;
  constructor(status: number, failure: AdapterError, rejectsAssignee: boolean) {
    super(failure.kind, failure.message, { retryAt: failure.retryAt });
    this.status = status;
    this.rejectsAssignee = rejectsAssignee;
  }
}

const validationWire = z.object({ errors: z.array(z.unknown()) });
const assigneeError = z.object({ field: z.literal('assignee') });

/** True when a 422 body names the `assignee` parameter among its validation errors. */
function rejectsAssignee(body: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return false;
  }
  const parsed = validationWire.safeParse(value);
  // Each entry is checked on its own: GitHub can mix strings and objects in one array.
  return (
    parsed.success && parsed.data.errors.some((entry) => assigneeError.safeParse(entry).success)
  );
}

const MALFORMED = 'Malformed GitHub issue response';
const text = z.string().min(1);
const issueWire = z.object({
  node_id: text,
  number: z.int().positive(),
  title: text,
  state: text,
  html_url: text,
  updated_at: text.refine((value) => !Number.isNaN(Date.parse(value))),
  labels: z.array(z.object({ name: text })),
  assignee: z.object({ login: text }).nullish(),
  assignees: z.array(z.object({ login: text })).nullish(),
  user: z.object({ login: text }).nullish(),
  milestone: z.object({ title: text }).nullish(),
  pull_request: z.unknown().optional(),
  comments: z.int().nonnegative().optional(),
});
type IssueWire = z.output<typeof issueWire>;
const milestoneWire = z.object({ title: z.string(), number: z.int().positive() });
const repositoryWire = z.object({ id: z.int().positive() });
const PAGINATION = 'Malformed GitHub issue pagination';

function issueNumber(ref: TicketEntityRef, repo: string): number {
  const match = /^(.+)#([1-9]\d*)$/.exec(ref.key);
  if (match?.[1]?.toLowerCase() !== repo.toLowerCase())
    throw new AdapterError('config', 'Requested issue is outside its configured repository');
  const value = Number(match[2]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new AdapterError('transient', MALFORMED);
  return value;
}

function normalize(
  issue: IssueWire,
  trackerId: string,
  repo: string,
  inFilter: boolean,
): TicketFacts {
  if (issue.pull_request !== undefined)
    throw new AdapterError('transient', 'A pull request cannot be a tracker ticket');
  return {
    trackerId,
    id: issue.node_id,
    key: `${repo}#${String(issue.number)}`,
    title: issue.title,
    status: issue.state,
    assignee: issue.assignee?.login ?? null,
    sprint: issue.milestone?.title ?? null,
    labels: issue.labels.map((label) => label.name),
    inFilter,
    url: issue.html_url,
    updatedAt: new Date(issue.updated_at).toISOString(),
  };
}

function matchesFilter(issue: IssueWire, tracker: Tracker): boolean {
  if (
    tracker.author !== undefined &&
    issue.user?.login.toLowerCase() !== tracker.author.toLowerCase()
  )
    return false;
  if (tracker.assignee !== undefined) {
    const wanted = tracker.assignee.toLowerCase();
    const logins = [...(issue.assignees ?? []), ...(issue.assignee ? [issue.assignee] : [])];
    if (!logins.some((assignee) => assignee.login.toLowerCase() === wanted)) return false;
  }
  if (tracker.label === undefined && tracker.milestone === undefined) return true;
  if (tracker.label !== undefined)
    return issue.labels.some((label) => label.name === tracker.label);
  return issue.milestone?.title === tracker.milestone;
}

/**
 * The REST `core` budget from GitHub's rate-limit headers; undefined when remaining or reset is
 * invalid. An invalid `x-ratelimit-limit` is left out of the budget.
 */
function restBudget(headers: Headers): Batch['budget'] {
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining === null || reset === null) return undefined;
  if (!/^\d+$/.test(remaining) || !/^\d+$/.test(reset)) return undefined;
  const count = Number(remaining);
  const resetAt = new Date(Number(reset) * 1000);
  if (!Number.isSafeInteger(count) || Number.isNaN(resetAt.getTime())) return undefined;
  const iso = resetAt.toISOString();
  // Past the year 9999 the ISO string gets an extended year, which batchSchema rejects.
  if (!/^\d{4}-/.test(iso)) return undefined;
  const limit = Number(headers.get('x-ratelimit-limit')?.match(/^\d+$/)?.[0]);
  return Number.isSafeInteger(limit) && limit > 0
    ? { remaining: count, limit, resetAt: iso }
    : { remaining: count, resetAt: iso };
}

/**
 * Lists open filter issues, or every open issue when neither label nor milestone is set, and
 * resolves requested tickets missing from that listing. With `tracker.author` the listing sends
 * `creator`, and a requested issue opened by another login, or by no login, is out of filter.
 * With `tracker.assignee` the listing sends `assignee`, a requested issue is out of filter unless
 * the login is among its assignees, and a first listing page that GitHub rejects with 422 for
 * the `assignee` field rejects the poll as a config error.
 */
export function createGithubIssuesAdapter(options: GithubIssuesOptions): Adapter {
  const transport = options.fetch ?? fetch;
  const [owner, name] = options.tracker.repo.split('/');
  if (!owner || !name) throw new AdapterError('config', 'Invalid GitHub Issues repository');
  const root = `https://api.github.com/repos/${owner}/${name}`;

  async function request(
    url: string,
    signal: AbortSignal,
  ): Promise<{ value: unknown; next?: string }> {
    return withTimeout(signal, 'GitHub issue request timed out', async (timed) => {
      let response: Response;
      try {
        response = await transport(url, {
          signal: timed,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${options.token}`,
            'x-github-api-version': '2022-11-28',
          },
        });
      } catch {
        throw new AdapterError('transient', 'GitHub issue request failed');
      }
      budget = restBudget(response.headers) ?? budget;
      if (!response.ok) {
        const body = await response.text();
        const failure = classifyHttpFailure(
          { status: response.status, headers: response.headers, body },
          options.now(),
        );
        throw new GithubIssuesHttpError(
          response.status,
          failure,
          response.status === 422 && rejectsAssignee(body),
        );
      }
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw new AdapterError('transient', 'Malformed GitHub issue response');
      }
      const next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      return { value, ...(next === undefined ? {} : { next }) };
    });
  }

  let repositoryId: number | undefined;
  /** The budget of the current poll's last response that carried one. */
  let budget: Batch['budget'];
  // Read through a function: `request` writes it during the awaits after poll resets it.
  const lastBudget = (): Batch['budget'] => budget;

  /** Rejects a next link outside this repository before any request goes to it. */
  async function checkNext(next: string, signal: AbortSignal): Promise<void> {
    let pageUrl: URL;
    try {
      pageUrl = new URL(next);
    } catch {
      throw new AdapterError('transient', PAGINATION);
    }
    const base = new URL(root);
    if (pageUrl.origin !== base.origin) throw new AdapterError('transient', PAGINATION);
    if (pageUrl.pathname === base.pathname + '/issues') return;
    if (pageUrl.pathname === base.pathname + '/milestones') return;
    const match = /^\/repositories\/([1-9]\d*)\/(?:issues|milestones)$/.exec(pageUrl.pathname);
    if (match === null) throw new AdapterError('transient', PAGINATION);
    repositoryId ??= parseWire(repositoryWire, (await request(root, signal)).value, MALFORMED).id;
    if (Number(match[1]) !== repositoryId) {
      repositoryId = undefined;
      throw new AdapterError('transient', PAGINATION);
    }
  }

  async function pages(
    url: string,
    signal: AbortSignal,
    allowPartial = false,
  ): Promise<{ values: unknown[]; complete: boolean }> {
    const results: unknown[] = [];
    const seen = new Set<string>();
    let next: string | undefined = url;
    while (next !== undefined) {
      if (seen.has(next)) throw new AdapterError('transient', 'GitHub issue pagination repeated');
      seen.add(next);
      let page: Awaited<ReturnType<typeof request>>;
      try {
        page = await request(next, signal);
      } catch (error) {
        // Only the first page proves the login unknown: a later page already listed it.
        if (
          allowPartial &&
          next === url &&
          options.tracker.assignee !== undefined &&
          error instanceof GithubIssuesHttpError &&
          error.rejectsAssignee
        )
          throw new AdapterError('config', 'Configured GitHub assignee is unknown');
        if (allowPartial && error instanceof AdapterError && error.kind === 'transient')
          return { values: results, complete: false };
        throw error;
      }
      results.push(
        ...parseWire(z.array(z.unknown()), page.value, 'Malformed GitHub issue listing'),
      );
      if (page.next !== undefined) {
        try {
          await checkNext(page.next, signal);
        } catch (error) {
          if (allowPartial && error instanceof AdapterError && error.kind === 'transient')
            return { values: results, complete: false };
          throw error;
        }
      }
      next = page.next;
    }
    return { values: results, complete: true };
  }

  /** True for a 404 or 410: the issue is gone. */
  const gone = (error: unknown) =>
    error instanceof GithubIssuesHttpError && (error.status === 404 || error.status === 410);
  /** True for a 403 that names no rate limit: the token cannot read the issue. */
  const denied = (error: unknown) =>
    error instanceof GithubIssuesHttpError && error.status === 403 && error.kind === 'auth';

  /**
   * The newest comment of each watched issue in `facts` whose gate moved (A11). A failed read
   * omits that issue; only a throttled read or an abort rejects.
   */
  async function watchedComments(
    watches: NonNullable<PollContext['commentWatches']>,
    facts: ReadonlyMap<number, TicketFacts>,
    counts: ReadonlyMap<number, number | undefined>,
    signal: AbortSignal,
  ): Promise<Map<number, TicketComments>> {
    const found = new Map<number, TicketComments>();
    for (const [number, fact] of facts) {
      const watch = watches.find((entry) => entry.ref.id === fact.id);
      if (watch === undefined) continue;
      const count = counts.get(number);
      const gate = issueCommentGate(fact.updatedAt, count);
      if (count === undefined || gate === undefined || gate === watch.gate) continue;
      try {
        found.set(number, {
          gate,
          newest: await readNewestComment(request, root, number, count, signal),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof AdapterError && error.kind === 'throttled') throw error;
      }
    }
    return found;
  }

  async function milestoneNumber(signal: AbortSignal): Promise<number | undefined> {
    if (options.tracker.milestone === undefined) return undefined;
    let milestones: unknown[];
    try {
      milestones = (await pages(`${root}/milestones?state=all&per_page=100`, signal)).values;
    } catch (error) {
      if (error instanceof GithubIssuesHttpError && error.status === 404)
        throw new AdapterError('config', 'GitHub Issues repository is unavailable');
      throw error;
    }
    const match = parseWire(z.array(milestoneWire), milestones, MALFORMED).find(
      (entry) => entry.title === options.tracker.milestone,
    );
    if (match === undefined)
      throw new AdapterError('config', 'Configured GitHub milestone is missing');
    return match.number;
  }

  return {
    id: options.id,
    intervalMs: options.intervalMs,
    async poll(ctx): Promise<Batch> {
      budget = undefined;
      const observedAt = new Date(options.now()).toISOString();
      const milestone = await milestoneNumber(ctx.signal);
      const filter = new URL(`${root}/issues`);
      filter.searchParams.set('state', 'open');
      filter.searchParams.set('per_page', '100');
      if (options.tracker.label !== undefined)
        filter.searchParams.set('labels', options.tracker.label);
      if (milestone !== undefined) filter.searchParams.set('milestone', String(milestone));
      if (options.tracker.author !== undefined)
        filter.searchParams.set('creator', options.tracker.author);
      if (options.tracker.assignee !== undefined)
        filter.searchParams.set('assignee', options.tracker.assignee);
      let listed: unknown[] = [];
      let complete = true;
      try {
        const result = await pages(filter.toString(), ctx.signal, true);
        listed = result.values;
        complete = result.complete;
      } catch (error) {
        if (error instanceof GithubIssuesHttpError && error.status === 404)
          throw new AdapterError('config', 'GitHub Issues repository is unavailable');
        if (error instanceof AdapterError && error.kind === 'transient') complete = false;
        else throw error;
      }
      const facts = new Map<number, TicketFacts>();
      const counts = new Map<number, number | undefined>();
      for (const value of listed) {
        const issue = parseWire(issueWire, value, MALFORMED);
        if (issue.pull_request !== undefined) continue;
        facts.set(issue.number, normalize(issue, options.id, options.tracker.repo, true));
        counts.set(issue.number, issue.comments);
      }
      const entities: Batch['entities'] = [];
      for (const ref of ctx.observe.tickets) {
        if (ref.trackerId !== options.id)
          throw new AdapterError('transient', 'Ticket request belongs to another source');
        const issueNo = issueNumber(ref, options.tracker.repo);
        let fact = facts.get(issueNo);
        if (fact === undefined) {
          try {
            const detail = parseWire(
              issueWire,
              (await request(`${root}/issues/${String(issueNo)}`, ctx.signal)).value,
              MALFORMED,
            );
            if (detail.pull_request !== undefined) {
              entities.push({ ref, status: 'not_found' });
              continue;
            }
            fact = normalize(
              detail,
              options.id,
              options.tracker.repo,
              matchesFilter(detail, options.tracker),
            );
            facts.set(issueNo, fact);
            counts.set(issueNo, detail.comments);
          } catch (error) {
            if (gone(error)) {
              entities.push({ ref, status: 'not_found' });
              continue;
            }
            if (denied(error)) {
              entities.push({ ref, status: 'no_access' });
              continue;
            }
            throw error;
          }
        }
        if (ref.id !== undefined && fact.id !== ref.id)
          throw new AdapterError('transient', 'GitHub returned a different issue id');
        entities.push({ ref, status: 'ok' });
      }
      const comments = await watchedComments(ctx.commentWatches ?? [], facts, counts, ctx.signal);
      if (ctx.signal.aborted) throw new AdapterError('transient', 'GitHub issue poll aborted');
      const reported = lastBudget();
      return {
        source: options.id,
        observedAt,
        complete,
        items: [...facts].map(([number, item]) => {
          const read = comments.get(number);
          return { kind: 'ticket', facts: item, ...(read === undefined ? {} : { comments: read }) };
        }),
        entities,
        ...(reported === undefined ? {} : { budget: reported }),
      };
    },
    async newestComment(ref, ctx) {
      if (ref.trackerId !== options.id)
        throw new AdapterError('transient', 'Ticket request belongs to another source');
      const issueNo = issueNumber(ref, options.tracker.repo);
      let detail: IssueWire;
      try {
        detail = parseWire(
          issueWire,
          (await request(`${root}/issues/${String(issueNo)}`, ctx.signal)).value,
          MALFORMED,
        );
      } catch (error) {
        if (gone(error)) return { status: 'not_found' };
        if (denied(error)) return { status: 'no_access' };
        throw error;
      }
      if (detail.pull_request !== undefined) return { status: 'not_found' };
      if (ref.id !== undefined && detail.node_id !== ref.id)
        throw new AdapterError('transient', 'GitHub returned a different issue id');
      const count = detail.comments;
      const gate = issueCommentGate(new Date(detail.updated_at).toISOString(), count);
      if (count === undefined || gate === undefined)
        throw new AdapterError('transient', 'GitHub issue omitted its comment count');
      // Core refuses a watch on a closed issue, so its comments are not read: their request
      // could only fail that refusal.
      if (detail.state === 'closed')
        return { status: 'ok', ticketStatus: detail.state, gate, newest: null };
      try {
        const newest = await readNewestComment(request, root, issueNo, count, ctx.signal);
        return { status: 'ok', ticketStatus: detail.state, gate, newest };
      } catch (error) {
        if (gone(error)) return { status: 'not_found' };
        if (denied(error)) return { status: 'no_access' };
        throw error;
      }
    },
  };
}
