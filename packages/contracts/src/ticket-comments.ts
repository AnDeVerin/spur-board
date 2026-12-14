// The ticket comment watch (A11): the opaque gate, the newest comment of a ticket and the
// on-demand newest-comment read. No wire format of any tracker appears here.
import { z } from 'zod';
import type { PollPrError, TicketEntityRef } from './adapters.ts';
import type { Result } from './errors.ts';
import { webUrl } from './facts.ts';

/** Longest comment excerpt an adapter hands to core, in UTF-16 code units. */
export const COMMENT_EXCERPT_MAX = 500;

/**
 * Opaque, adapter-issued state of a ticket's comments. Core stores it, echoes it in
 * `PollContext.commentWatches` and never parses it (A11).
 */
export const commentGateSchema = z.string().min(1).brand<'CommentGate'>();
export type CommentGate = z.output<typeof commentGateSchema>;

/** One ticket comment. `excerpt` is untrusted ticket text. */
const ticketCommentSchema = z.strictObject({
  id: z.string().min(1).describe('Stable id of the comment in the tracker.'),
  author: z
    .string()
    .min(1)
    .max(256)
    .nullable()
    .describe(
      'Display name or login of the author; null when the tracker names none or restricts the comment.',
    ),
  at: z.iso.datetime().describe('When the comment was created.'),
  url: webUrl.describe('Web URL of the comment.'),
  excerpt: z
    .string()
    .max(COMMENT_EXCERPT_MAX)
    .describe(
      'Start of the comment body as plain text; untrusted ticket text. Empty for a restricted comment.',
    ),
});
export type TicketComment = z.output<typeof ticketCommentSchema>;

/** What a poll read of a watched ticket's comments found after its gate moved (A11). */
export const ticketCommentsSchema = z.strictObject({
  gate: commentGateSchema.describe('Gate of the ticket read in this poll.'),
  newest: ticketCommentSchema.nullable().describe('Newest comment; null when the ticket has none.'),
});
export type TicketComments = z.output<typeof ticketCommentsSchema>;

/** What an on-demand newest-comment read answered; the runner parses the adapter value with it. */
export const ticketCommentValueSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok').describe('The ticket and its newest comment were read.'),
    ticketStatus: z.string().min(1).describe('Tracker status of the ticket in this read.'),
    gate: commentGateSchema.describe('Gate of this ticket read.'),
    newest: ticketCommentSchema
      .nullable()
      .describe('Newest comment; null when the ticket has none.'),
  }),
  z.strictObject({
    status: z.enum(['not_found', 'no_access']).describe('The tracker did not show the ticket.'),
  }),
]);
export type TicketCommentValue = z.output<typeof ticketCommentValueSchema>;

export type TicketCommentResult = Result<TicketCommentValue, PollPrError>;

/** One open hold watch core passes to a tracker poll, matched by the ticket's stable id. */
export interface CommentWatch {
  ref: TicketEntityRef & { id: string };
  gate: CommentGate;
}

/** Reads a ticket's newest comment out of turn through the runner; commits nothing. */
export interface TicketCommentReader {
  /**
   * Queues one read of `ref` on the source's single-flight chain, after any poll in flight: the
   * ticket, then its newest comment, one attempt each. It never rejects and changes no source
   * state. `source` is the id core builds with `trackerSourceId`.
   */
  newestComment(
    source: string,
    ref: TicketEntityRef,
    options: { timeoutMs: number },
  ): Promise<TicketCommentResult>;
}
