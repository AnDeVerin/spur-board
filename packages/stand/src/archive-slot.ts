// The weekly archive slot as a restore meets it: a snapshot whose restored clock would reach the
// slot of one of its Done tasks is seeded again instead.
import type { Config } from '@spur-board/contracts';
import { lastLocalSlot } from '@spur-board/core';

const WEEK_MS = 7 * 24 * 60 * 60_000;

/** The first archive slot at or after `at`: a Done task that ended at `at` is archived by it. */
export function slotFrom(
  at: number,
  { digest, archive }: Pick<Config, 'digest' | 'archive'>,
): number {
  const slot = (time: number): number => lastLocalSlot(time, digest.tz, archive.doneWeekday);
  if (slot(at) === at) return at;
  // A week on lands on or past the next slot; a day more covers a week a DST change lengthens.
  const next = slot(at + WEEK_MS);
  return next > at ? next : slot(at + WEEK_MS + 24 * 60 * 60_000);
}
