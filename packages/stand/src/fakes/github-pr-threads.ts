// The review threads of a fake pull request: the `review --threads`, `reply` and `resolve` verbs
// and the `reviewThreads` view.
import type { Pr, Verb } from './github-pr-control.ts';
import { pageBack } from './github-pr-paging.ts';
import type { Args } from './graphql.ts';

type ThreadVerb = Extract<Verb, { verb: 'review' | 'reply' | 'resolve' }>;

export const threadId = (pr: Pr, i: number): string => `PRRT_${String(pr.number)}_${String(i)}`;

/**
 * Applies a thread verb after its review, if any, was added as the newest of `pr.reviews`:
 * `review` opens its threads, rooted in that review with `inline`; `reply` adds that review's
 * comment to the thread; `resolve` resolves the thread, or every thread.
 */
export function applyThreads(pr: Pr, command: ThreadVerb): void {
  const newest = pr.reviews.length - 1;
  if (command.verb === 'review') {
    const opened = Array.from({ length: command.threads }, () => ({
      isResolved: false,
      isOutdated: false,
      comments: command.inline ? [{ review: newest, lastEditedAt: null }] : [],
    }));
    pr.reviewThreads = [...pr.reviewThreads, ...opened];
    return;
  }
  pr.reviewThreads = pr.reviewThreads.map((thread, i) => {
    if (command.thread !== undefined && command.thread !== threadId(pr, i)) return thread;
    if (command.verb === 'resolve') return { ...thread, isResolved: true };
    // A root `review --threads` opened belongs to no review; it stays first.
    const root = thread.comments.length === 0 ? [{ review: null, lastEditedAt: null }] : [];
    const reply = { review: newest, lastEditedAt: null };
    return { ...thread, comments: [...root, ...thread.comments, reply] };
  });
}

/**
 * The `reviewThreads` nodes of `pr` at `url`. A thread links through its first comment, as on
 * GitHub; one opened without comments, as `review --threads` does without `inline`, lists a root
 * comment of no review.
 */
export function threadsView(pr: Pr, url: string, reviewId: (i: number) => string) {
  const n = String(pr.number);
  return pr.reviewThreads.map((thread, t) => {
    const seeded = thread.comments.length > 0;
    const listed = seeded ? thread.comments : [{ review: null, lastEditedAt: null }];
    const inline = listed.map((comment, c) => ({
      id: `PRRC_${n}_${String(t)}_${String(c)}`,
      url: `${url}#discussion_r${String(t)}${seeded ? `_${String(c)}` : ''}`,
      lastEditedAt: comment.lastEditedAt,
      pullRequestReview: comment.review === null ? null : { id: reviewId(comment.review) },
    }));
    return {
      id: threadId(pr, t),
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      comments: (args: Args) => pageBack('threadComments', inline, args),
    };
  });
}
