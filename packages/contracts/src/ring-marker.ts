// The marker that ties a board ring text in a Spur session queue to its notification and ring.
import { z } from 'zod';

export const queuedRingSchema = z
  .strictObject({
    notification: z.int().positive().describe('Board notification the queued ring belongs to.'),
    ring: z.int().positive().describe('Ring number within that notification series.'),
  })
  .describe('One board ring waiting in the session queue.');

/** The marker that ends a board ring text: `(N<notification>-<ring>)`. */
export function ringMarker(notification: number, ring: number): string {
  return `(N${String(notification)}-${String(ring)})`;
}

/** The notification and ring a text ends with, or null when it ends with no valid marker. */
export function parseRingMarker(text: string): { notification: number; ring: number } | null {
  const match = /\(N([1-9]\d*)-([1-9]\d*)\)$/.exec(text);
  if (!match) return null;
  const parsed = queuedRingSchema.safeParse({
    notification: Number(match[1]),
    ring: Number(match[2]),
  });
  return parsed.success ? parsed.data : null;
}
