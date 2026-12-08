/**
 * Moments and durations in operator texts. Display only: keys, fingerprints and structured fields
 * keep the exact ISO time or millisecond count.
 */

const HOUR_MS = 3_600_000;

/** One formatter per time zone: building one costs far more than using it. */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let formatter = FORMATTERS.get(tz);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    FORMATTERS.set(tz, formatter);
  }
  return formatter;
}

/** The wall-clock fields of `ms` in `tz`, two-digit except the year. */
function wallParts(ms: number, tz: string) {
  const parts = formatterFor(tz).formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}

/** The UTC offset of `tz` at `ms`, in milliseconds. */
function offsetAt(ms: number, tz: string): number {
  // Out of the Date range, as at the edges of the 3-hour probes: no offset, never a throw.
  if (Number.isNaN(new Date(ms).getTime())) return Number.NaN;
  const wall = wallParts(ms, tz);
  const local = Date.UTC(
    Number(wall.year),
    Number(wall.month) - 1,
    Number(wall.day),
    Number(wall.hour),
    Number(wall.minute),
    Number(wall.second),
  );
  return local - Math.floor(ms / 1000) * 1000;
}

/**
 * Whether the wall time of `ms` in `tz` also names another instant, as in the repeated hour of a
 * clock fall-back: an offset change within 3 hours whose shifted instant shows the same wall time.
 */
function ambiguous(ms: number, tz: string, offset: number): boolean {
  return [ms - 3 * HOUR_MS, ms + 3 * HOUR_MS].some((near) => {
    const other = offsetAt(near, tz);
    if (other === offset) return false;
    const twin = ms + offset - other;
    return twin !== ms && offsetAt(twin, tz) === other;
  });
}

/** `+02:00` for an offset of two hours. */
function offsetText(offset: number): string {
  const minutes = Math.abs(offset) / 60_000;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * `YYYY-MM-DD HH:MM` in the time zone `tz`; `date: false` leaves out the date, `seconds: true`
 * adds `:SS` and `milliseconds: true` adds `:SS.mmm`. A wall time the zone shows twice, in the repeated hour of a clock fall-back, adds its
 * UTC offset, such as `2026-10-25 02:45 +02:00`. An unparsable `at` comes back as `String(at)`.
 */
export function formatInstant(
  at: string | number | Date,
  tz: string,
  options: { date?: boolean; seconds?: boolean; milliseconds?: boolean } = {},
): string {
  const ms = (at instanceof Date ? at : new Date(at)).getTime();
  if (Number.isNaN(ms)) return String(at);
  const wall = wallParts(ms, tz);
  const fraction = `.${String(((ms % 1000) + 1000) % 1000).padStart(3, '0')}`;
  const seconds =
    options.milliseconds === true
      ? `:${wall.second}${fraction}`
      : options.seconds === true
        ? `:${wall.second}`
        : '';
  const clock = `${wall.hour}:${wall.minute}${seconds}`;
  const text = options.date === false ? clock : `${wall.year}-${wall.month}-${wall.day} ${clock}`;
  const offset = offsetAt(ms, tz);
  return ambiguous(ms, tz, offset) ? `${text} ${offsetText(offset)}` : text;
}

const UNITS = [
  ['d', 86_400],
  ['h', 3_600],
  ['min', 60],
  ['s', 1],
] as const;

/** The text `formatDuration` shows for `ms` and the milliseconds that text stands for. */
function durationShown(ms: number): { text: string; shownMs: number } {
  if (!Number.isFinite(ms) || ms <= 0) return { text: '0 s', shownMs: 0 };
  if (ms < 1000) return { text: `${String(Math.floor(ms))} ms`, shownMs: Math.floor(ms) };
  const seconds = Math.floor(ms / 1000);
  const index = UNITS.findIndex(([, size]) => seconds >= size);
  const [unit, size] = UNITS[index] ?? ['s', 1];
  const count = Math.floor(seconds / size);
  const head = `${String(count)} ${unit}`;
  const next = UNITS[index + 1];
  if (next === undefined) return { text: head, shownMs: count * size * 1000 };
  const rest = Math.floor((seconds % size) / next[1]);
  return {
    text: rest === 0 ? head : `${head} ${String(rest)} ${next[0]}`,
    shownMs: (count * size + rest * next[1]) * 1000,
  };
}

/**
 * `ms` floored to whole seconds, as its largest non-zero unit plus the next unit down when that
 * is non-zero: `10 min 5 s`, `1 h`, `0 s`. A positive `ms` under a second shows as whole
 * milliseconds, `150 ms`; zero, a negative or a non-finite `ms` is `0 s`.
 */
export function formatDuration(ms: number): string {
  return durationShown(ms).text;
}

/**
 * `formatDuration` when its text stands for exactly `ms`, otherwise `<ms> ms`, for a text that is
 * the only place a configured or measured duration appears: `1 h`, `3630000 ms`, `15400 ms`.
 */
export function formatDurationExact(ms: number): string {
  const { text, shownMs } = durationShown(ms);
  return shownMs === ms || text === '0 s' ? text : `${String(ms)} ms`;
}
