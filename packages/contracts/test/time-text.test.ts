import { describe, expect, it } from 'vitest';
import { formatDuration, formatDurationExact, formatInstant } from '../src/index.ts';

describe('formatDuration', () => {
  it.each([
    [605_313, '10 min 5 s'],
    [600_000, '10 min'],
    [3_725_000, '1 h 2 min'],
    [90_061_000, '1 d 1 h'],
    [86_700_000, '1 d'],
    [30_012, '30 s'],
    [999, '999 ms'],
    [1, '1 ms'],
    [0, '0 s'],
    [-5, '0 s'],
    [Number.NaN, '0 s'],
    [Number.POSITIVE_INFINITY, '0 s'],
  ])('formats %d ms as %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('formatDurationExact', () => {
  it.each([
    [150, '150 ms'],
    [1500, '1500 ms'],
    [2000, '2 s'],
    [60_000, '1 min'],
    [3_600_000, '1 h'],
    [3_630_000, '3630000 ms'],
    [3_659_000, '3659000 ms'],
    [3_660_000, '1 h 1 min'],
    [15_000, '15 s'],
    [15_400, '15400 ms'],
    [90_061_000, '90061000 ms'],
    [90_000_000, '1 d 1 h'],
    [0, '0 s'],
    [-5, '0 s'],
    [Number.NaN, '0 s'],
    [1.5, '1.5 ms'],
  ])('formats %d ms as %s, never rounding', (ms, text) => {
    expect(formatDurationExact(ms)).toBe(text);
  });
});

describe('formatInstant', () => {
  const AT = '2026-12-06T20:18:07.046Z';

  it.each([
    ['Europe/Berlin', '2026-12-06 21:18'],
    ['Asia/Kolkata', '2026-12-07 01:48'],
    ['UTC', '2026-12-06 20:18'],
  ])('shows the date and minute in %s', (tz, text) => {
    expect(formatInstant(AT, tz)).toBe(text);
  });

  it('shows only the clock time with date false', () => {
    expect(formatInstant(AT, 'Asia/Kolkata', { date: false })).toBe('01:48');
  });

  it('takes a number or a Date the same as an ISO string', () => {
    expect(formatInstant(Date.parse(AT), 'Asia/Kolkata')).toBe('2026-12-07 01:48');
    expect(formatInstant(new Date(AT), 'Asia/Kolkata')).toBe('2026-12-07 01:48');
  });

  it('adds seconds and milliseconds with milliseconds true', () => {
    expect(formatInstant(AT, 'UTC', { milliseconds: true })).toBe('2026-12-06 20:18:07.046');
    expect(formatInstant(AT, 'Asia/Kolkata', { date: false, milliseconds: true })).toBe(
      '01:48:07.046',
    );
    expect(formatInstant('2026-10-25T00:45:05.100Z', 'Europe/Berlin', { milliseconds: true })).toBe(
      '2026-10-25 02:45:05.100 +02:00',
    );
  });

  it('adds seconds with seconds true', () => {
    expect(formatInstant(AT, 'UTC', { seconds: true })).toBe('2026-12-06 20:18:07');
    expect(formatInstant(AT, 'Asia/Kolkata', { date: false, seconds: true })).toBe('01:48:07');
  });

  it.each([
    ['2026-10-25T00:45:00Z', '2026-10-25 02:45 +02:00', '02:45 +02:00'],
    ['2026-10-25T01:15:00Z', '2026-10-25 02:15 +01:00', '02:15 +01:00'],
    ['2026-10-24T23:45:00Z', '2026-10-25 01:45', '01:45'],
    ['2026-10-25T02:15:00Z', '2026-10-25 03:15', '03:15'],
    ['2026-03-29T01:30:00Z', '2026-03-29 03:30', '03:30'],
  ])('adds the offset to %s only in the repeated hour of Europe/Berlin', (at, text, clock) => {
    expect(formatInstant(at, 'Europe/Berlin')).toBe(text);
    expect(formatInstant(at, 'Europe/Berlin', { date: false })).toBe(clock);
    expect(formatInstant(at, 'UTC')).not.toMatch(/[+-]\d{2}:\d{2}$/);
  });

  it('adds a negative offset in the repeated hour west of UTC', () => {
    expect(formatInstant('2026-11-01T05:30:00Z', 'America/New_York')).toBe(
      '2026-11-01 01:30 -04:00',
    );
    expect(formatInstant('2026-11-01T06:30:00Z', 'America/New_York')).toBe(
      '2026-11-01 01:30 -05:00',
    );
  });

  it('never throws at the edge of the Date range', () => {
    expect(formatInstant(8.64e15, 'Europe/Berlin')).toBe('275760-09-13 02:00');
  });

  it('returns an unparsable input as it is', () => {
    expect(formatInstant('not a date', 'UTC')).toBe('not a date');
    expect(formatInstant(Number.NaN, 'UTC')).toBe('NaN');
  });
});
