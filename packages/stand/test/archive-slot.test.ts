import { describe, expect, it } from 'vitest';
import { shiftPastSlot, SLOT_MARGIN_MS, slotFrom } from '../src/archive-slot.ts';

const UTC = { digest: { tz: 'UTC' }, archive: { doneWeekday: 'saturday' } } as const;
const SLOT = Date.parse('2026-12-05T00:00:00.000Z');
const at = (iso: string): number => Date.parse(iso);

describe('slotFrom', () => {
  it('is the next slot after a time before it', () => {
    expect(slotFrom(at('2026-12-04T22:40:00Z'), UTC)).toBe(SLOT);
    expect(slotFrom(at('2026-11-29T12:00:00Z'), UTC)).toBe(SLOT);
  });

  it('is the slot itself at the slot, and a week on just after it', () => {
    expect(slotFrom(SLOT, UTC)).toBe(SLOT);
    expect(slotFrom(SLOT + 1, UTC)).toBe(at('2026-12-12T00:00:00Z'));
  });

  it('follows the timezone and weekday', () => {
    const berlin = { digest: { tz: 'Europe/Berlin' }, archive: { doneWeekday: 'monday' } } as const;
    expect(slotFrom(at('2026-12-06T22:30:00Z'), berlin)).toBe(at('2026-12-06T23:00:00Z'));
    // A week that the end of DST makes 169 hours long: a week on is still short of the slot.
    expect(slotFrom(at('2026-10-18T22:30:00Z'), berlin)).toBe(at('2026-10-25T23:00:00Z'));
  });
});

describe('shiftPastSlot', () => {
  it('moves the clock 1 ms past a slot inside the margin', () => {
    for (const now of [SLOT - 1, at('2026-12-04T22:40:00Z'), SLOT - SLOT_MARGIN_MS + 1, SLOT]) {
      const shift = shiftPastSlot(now, UTC);
      expect(now + shift).toBe(SLOT + 1);
    }
  });

  it('leaves the clock alone outside the margin', () => {
    expect(shiftPastSlot(SLOT - SLOT_MARGIN_MS, UTC)).toBe(0);
    expect(shiftPastSlot(SLOT + 1, UTC)).toBe(0);
    expect(shiftPastSlot(at('2026-12-02T10:00:00Z'), UTC)).toBe(0);
  });

  it('leaves a seed and a restore-reset of reviews-board-busy a margin to the slot', () => {
    // Both make its two 25-minute shifts; the margin also leaves time for the real seconds.
    expect(SLOT_MARGIN_MS).toBeGreaterThan(2 * 2 * 25 * 60_000 + 60_000);
  });
});
