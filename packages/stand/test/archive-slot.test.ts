import { describe, expect, it } from 'vitest';
import { slotFrom } from '../src/archive-slot.ts';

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
