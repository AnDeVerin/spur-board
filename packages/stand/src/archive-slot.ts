// The weekly archive slot as the stand clock meets it: a seed starts clear of it, and a restore
// stops before it.
import type { Config } from '@spur-board/contracts';
import { lastLocalSlot } from '@spur-board/core';

/**
 * How long before the archive slot a seed moves the stand clock past it first. It covers a seed
 * and a restore-reset of the same scenario with the clock shifts of each: the largest is 50 minutes.
 */
export const SLOT_MARGIN_MS = 3 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

type Archive = Pick<Config, 'digest' | 'archive'>;

/** The first archive slot at or after `at`: a Done task that ended at `at` is archived by it. */
export function slotFrom(at: number, { digest, archive }: Archive): number {
  const slot = (time: number): number => lastLocalSlot(time, digest.tz, archive.doneWeekday);
  if (slot(at) === at) return at;
  // A week on lands on or past the next slot; a day more covers a week a DST change lengthens.
  const next = slot(at + WEEK_MS);
  return next > at ? next : slot(at + WEEK_MS + 24 * 60 * 60_000);
}

/**
 * How far to move the stand clock at `now` before a seed, so no archive slot falls within
 * `SLOT_MARGIN_MS` after it: 0 when none does, else up to 1 ms past the slot.
 */
export function shiftPastSlot(now: number, config: Archive): number {
  const slot = slotFrom(now, config);
  return slot - now < SLOT_MARGIN_MS ? slot - now + 1 : 0;
}
