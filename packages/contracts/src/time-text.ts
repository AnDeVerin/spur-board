/**
 * Moments and durations in operator texts. Display only: keys, fingerprints and structured fields
 * keep the exact ISO time or millisecond count.
 */

/**
 * `YYYY-MM-DD HH:MM`, or `HH:MM` with `date: false`, in the time zone `tz`. An unparsable `at`
 * comes back as `String(at)`.
 */
export function formatInstant(
  at: string | number | Date,
  tz: string,
  options: { date?: boolean } = {},
): string {
  const date = options.date ?? true;
  const moment = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(moment.getTime())) return String(at);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    ...(date ? { year: 'numeric', month: '2-digit', day: '2-digit' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(moment);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';
  const time = `${part('hour')}:${part('minute')}`;
  return date ? `${part('year')}-${part('month')}-${part('day')} ${time}` : time;
}

const UNITS = [
  ['d', 86_400],
  ['h', 3_600],
  ['min', 60],
  ['s', 1],
] as const;

/**
 * `ms` floored to whole seconds, as its largest non-zero unit plus the next unit down when that
 * is non-zero: `10 min 5 s`, `1 h`, `0 s`. A negative or non-finite `ms` is `0 s`.
 */
export function formatDuration(ms: number): string {
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const index = UNITS.findIndex(([, size]) => seconds >= size);
  if (index === -1) return '0 s';
  const [unit, size] = UNITS[index]!;
  const head = `${String(Math.floor(seconds / size))} ${unit}`;
  const next = UNITS[index + 1];
  if (next === undefined) return head;
  const rest = Math.floor((seconds % size) / next[1]);
  return rest === 0 ? head : `${head} ${String(rest)} ${next[0]}`;
}
