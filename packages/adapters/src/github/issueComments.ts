// The A11 comment watch of a GitHub issue: the gate of one issue read and its newest comment.
import {
  AdapterError,
  COMMENT_EXCERPT_MAX,
  commentGateSchema,
  type CommentGate,
  type TicketComment,
} from '@spur-board/contracts';
import { z } from 'zod';
import { parseWire } from '../runner/wire.ts';

const COMMENTS_PER_PAGE = 100;
const MALFORMED = 'Malformed GitHub issue comment response';
const text = z.string().min(1);
const commentWire = z.object({
  id: z.int().positive(),
  html_url: z.url({ protocol: /^https?$/ }),
  user: z.object({ login: text }).nullish(),
  created_at: text.refine((value) => !Number.isNaN(Date.parse(value))),
  body: z.string().nullish(),
});

/**
 * The gate of one issue read: its update time and comment count. GitHub keeps `updated_at` to
 * the second, so the count tells a comment apart from a read in the same second. Undefined when
 * the issue carries no count: the watch then reads nothing.
 */
export function issueCommentGate(
  updatedAt: string,
  count: number | undefined,
): CommentGate | undefined {
  if (count === undefined) return undefined;
  return commentGateSchema.parse(`${updatedAt}|${String(count)}`);
}

/**
 * Reads the newest of `count` comments of issue `number`: the last element of the last
 * `per_page=100` page, since GitHub lists comments oldest first. No comments sends no request.
 * An empty last page while `count` is positive is `transient`; a failed request rejects as
 * `request` rejects.
 */
export async function readNewestComment(
  request: (url: string, signal: AbortSignal) => Promise<{ value: unknown }>,
  root: string,
  number: number,
  count: number,
  signal: AbortSignal,
): Promise<TicketComment | null> {
  if (count === 0) return null;
  const url = new URL(`${root}/issues/${String(number)}/comments`);
  url.searchParams.set('per_page', String(COMMENTS_PER_PAGE));
  url.searchParams.set('page', String(Math.ceil(count / COMMENTS_PER_PAGE)));
  const page = parseWire(
    z.array(commentWire),
    (await request(url.toString(), signal)).value,
    MALFORMED,
  );
  const newest = page.at(-1);
  if (newest === undefined)
    throw new AdapterError('transient', 'GitHub issue comment page is empty');
  return {
    id: String(newest.id),
    author: newest.user?.login ?? null,
    at: new Date(newest.created_at).toISOString(),
    url: newest.html_url,
    excerpt: (newest.body ?? '').slice(0, COMMENT_EXCERPT_MAX),
  };
}
