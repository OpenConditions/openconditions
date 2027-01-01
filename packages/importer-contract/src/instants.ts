/** `YYYY-MM-DDThh:mm[:ss[.f]]` and `Z`, `±hh:mm` or `±hhmm`, its letters in either case. */
const INSTANT =
  /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):?(\d\d))$/i;

/**
 * The instant a publisher writes with its offset, in milliseconds since 1970,
 * or undefined where the text is none. Every reader of a feed has to take the
 * same texts for the same instants, or the identities of its readings depend on
 * which reader made them. So nothing is left to a language's own parser:
 *
 * - The date is one the calendar has, in the years 0000 to 9999 in UTC as well.
 * - Seconds may be left out, and a fraction follows seconds alone. There is no
 *   leap second.
 * - `24:00` is the midnight that follows, with nothing but zeros after it.
 * - A fraction of any length is cut off at the millisecond, never rounded.
 * - An offset is less than a day.
 * - White space around it is no part of it: a format that allows any takes it
 *   off first, as ECMAScript's `trim` does.
 */
export function instantMs(text: string): number | undefined {
  const match = INSTANT.exec(text);
  if (match === null) return undefined;
  const field = (at: number) => Number(match[at] ?? 0);
  const [year, month, day] = [field(1), field(2), field(3)];
  const [hour, minute, second] = [field(4), field(5), field(6)];
  const fraction = match[7] ?? "";
  const [offsetHour, offsetMinute] = [field(9), field(10)];
  const midnight = hour === 24 && minute === 0 && second === 0 && /^0*$/.test(fraction);
  if (hour > 23 && !midnight) return undefined;
  if (minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return undefined;
  const at = new Date(0);
  // Not `Date.UTC`, which takes the years 0 to 99 for the last century's.
  at.setUTCFullYear(year, month - 1, day);
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return undefined;
  const ms = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const offset = (match[8] === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  at.setTime(at.getTime() + ((hour * 60 + minute - offset) * 60 + second) * 1000 + ms);
  const utcYear = at.getUTCFullYear();
  return utcYear >= 0 && utcYear <= 9999 ? at.getTime() : undefined;
}
