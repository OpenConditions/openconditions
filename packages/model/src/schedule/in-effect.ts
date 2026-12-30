import type { Validity } from "../kernel/validity.js";
import type { Schedule } from "./schedule.js";
import { localDateInZone, zonedWallClockToInstant } from "./wall-clock.js";

const ICAL_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

/** Local HH:mm prefix in minutes. A published end may use 24:00 for midnight. */
export function parseHhMm(s: string | undefined): number | null {
  if (!s) return null;
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

const DAY_MS = 86_400_000;

/** Fixed ISO-8601 durations. Calendar months and years have no fixed length. */
export function isoDurationToMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const m = iso.match(
    /^P(?!$)(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/,
  );
  if (!m) return null;
  const [, w, d, h, mi, s] = m;
  const ms =
    (Number(w ?? 0) * 7 + Number(d ?? 0)) * DAY_MS +
    (Number(h ?? 0) * 3_600 + Number(mi ?? 0) * 60 + Number(s ?? 0)) * 1_000;
  return Number.isSafeInteger(ms) ? ms : null;
}

function occurrenceDurationMs(s: Schedule): number | null {
  if (s.duration !== undefined) return isoDurationToMs(s.duration);
  const a = parseHhMm(s.startTime);
  const b = parseHhMm(s.endTime);
  if (a != null && b != null) {
    let mins = b - a;
    if (mins <= 0) mins += 24 * 60;
    return mins * 60_000;
  }
  return 24 * 3_600 * 1_000;
}

/**
 * How many local days before `at` an occurrence still covering `at` may have
 * started. A forward offset change can push a late start's end past
 * another local midnight. Keep a day for that shift, bounded at a year.
 */
function lookbackDays(duration: number): number {
  return Math.min(366, Math.ceil(duration / DAY_MS) + 1);
}

/**
 * A schedule's `startTime` as the `HH:mm:ss` wall clock it denotes, or `null`
 * when it is not a time at all. Feeds publish variants a strict wall-clock
 * parser rejects: a trailing `Z`, a UTC offset (DATEX `startTimeOfPeriod`), or
 * a 1-digit hour. A zone suffix is dropped rather than applied — a recurrence's
 * time of day is by definition local to `scheduleTimezone`, so `20:00:00+02:00`
 * on a `Europe/Berlin` schedule means 20:00 in Berlin, on both sides of a DST
 * boundary.
 */
function normalizeStartTime(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return null;
  const hour = Number(m[1]);
  if (hour > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) return null;
  return `${String(hour).padStart(2, "0")}:${m[2]}:${m[3] ?? "00"}`;
}

function addDaysLocal(localDate: string, delta: number): string {
  const d = new Date(`${localDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function calendarMatches(s: Schedule, localDate: string): boolean {
  if (s.startDate && localDate < s.startDate.slice(0, 10)) return false;
  if (s.endDate && localDate > s.endDate.slice(0, 10)) return false;
  if (s.exceptDate?.some((x) => x.slice(0, 10) === localDate)) return false;
  if (s.byDay && s.byDay.length > 0) {
    const dow = new Date(`${localDate}T00:00:00Z`).getUTCDay();
    const dayCode = ICAL_DAY[dow];
    if (dayCode === undefined || !s.byDay.includes(dayCode)) return false;
  }
  if (s.byMonth && s.byMonth.length > 0 && !s.byMonth.includes(Number(localDate.slice(5, 7)))) {
    return false;
  }
  if (
    s.byMonthDay &&
    s.byMonthDay.length > 0 &&
    !s.byMonthDay.includes(Number(localDate.slice(8, 10)))
  ) {
    return false;
  }
  return true;
}

interface Recurrence {
  tz: string;
  startTime: string;
  duration: number;
  singleDay?: string;
  startsOn: (day: string) => boolean;
}

/**
 * A recurrence is anchored to local calendar dates, never elapsed UTC days.
 * A weekly rule with weekdays selects all of them in each eligible week.
 * Without a start date only daily or every-week weekday rules have a phase.
 * Sub-day intervals and calendar durations are unevaluable.
 */
function recurrence(s: Schedule): Recurrence | undefined {
  const tz = s.scheduleTimezone;
  const startTime = normalizeStartTime(s.startTime ?? "00:00");
  const duration = occurrenceDurationMs(s);
  if (!tz || !startTime || duration === null) return undefined;
  const frequency = s.repeatFrequency ?? "P1D";
  const interval = frequency === "P1D" ? DAY_MS : isoDurationToMs(frequency);
  if (interval === null || interval === 0 || interval % DAY_MS !== 0) return undefined;
  // DATEX encodes a one-off period with equal first and last start
  // dates. Its duration can be much longer than a recurrence scan.
  if (s.startDate && s.startDate === s.endDate) {
    return {
      tz,
      startTime,
      duration,
      singleDay: s.startDate,
      startsOn: (day) => calendarMatches(s, day),
    };
  }
  const weekly = /^P\d+W$/.test(frequency) && !!s.byDay?.length;
  const period = weekly && interval === 7 * DAY_MS ? DAY_MS : interval;
  const count = s.repeatCount;
  if (period === DAY_MS && count === undefined) {
    return { tz, startTime, duration, startsOn: (day) => calendarMatches(s, day) };
  }
  if (!s.startDate) return undefined;
  const first = Date.parse(s.startDate.slice(0, 10));
  if (!Number.isFinite(first)) return undefined;
  // Weeks start on Monday. The first week may be partial.
  const anchor = weekly ? first - ((new Date(first).getUTCDay() + 6) % 7) * DAY_MS : first;
  const eligible = (day: string, time: number) =>
    (time - anchor) % period < (weekly ? 7 * DAY_MS : DAY_MS) && calendarMatches(s, day);

  // Count starts after calendar exclusions. State checks can run out of
  // order during transition search, so remember the last permitted start
  // and count each earlier date at most once per search.
  let cursor = first;
  let seen = 0;
  let last = Infinity;
  const startsOn = (day: string) => {
    const time = Date.parse(day);
    if (time < first || time > last || !eligible(day, time)) return false;
    if (count === undefined || time - first < count * DAY_MS) return true;
    while (cursor <= time && seen < count) {
      if (eligible(new Date(cursor).toISOString().slice(0, 10), cursor)) {
        seen++;
        if (seen === count) last = cursor;
      }
      cursor += DAY_MS;
    }
    return time <= last;
  };
  return { tz, startTime, duration, startsOn };
}

/**
 * Whether `at` falls inside an occurrence of a schema.org-shaped Schedule,
 * evaluated in its own timezone. A rule whose interval, zone or wall clock
 * cannot be evaluated is distinct from a rule that excludes the date.
 */
export function scheduleStateAt(s: Schedule, at: Date): "in" | "out" | "unevaluable" {
  const rule = recurrence(s);
  return rule ? stateAt(rule, at) : "unevaluable";
}

function stateAt(rule: Recurrence, at: Date): "in" | "out" | "unevaluable" {
  const { tz, startTime, duration, startsOn } = rule;
  let today: string;
  try {
    today = localDateInZone(at, tz);
  } catch {
    return "unevaluable";
  }
  let unevaluable = false;
  const lookback = rule.singleDay ? 0 : lookbackDays(duration);
  for (let delta = 0; delta >= -lookback; delta--) {
    const day = rule.singleDay ?? addDaysLocal(today, delta);
    if (!startsOn(day)) continue;
    const start = zonedWallClockToInstant(tz, `${day}T${startTime}`);
    if (!start) {
      unevaluable = true;
      continue;
    }
    const t0 = start.getTime();
    if (at.getTime() >= t0 && at.getTime() < t0 + duration) return "in";
  }
  return unevaluable ? "unevaluable" : "out";
}

/**
 * Whether a schedule is in effect at `at`. An unevaluable schedule is treated
 * as in effect: never suppress on missing data.
 */
export function scheduleOccursAt(s: Schedule, at: Date): boolean {
  return scheduleStateAt(s, at) !== "out";
}

/**
 * Whether an observation is in effect at `at`. The coarse `validFrom`/`validTo`
 * span and the `schedule` INTERSECT: `at` must fall inside the span and, when a
 * schedule is present, inside one of its occurrences. A missing or unparseable
 * bound leaves that side of the span unbounded, so an observation with neither
 * span nor schedule is always in effect.
 */
export function isInEffectAt(
  obs: { validFrom?: string | null; validTo?: string | null; schedule?: Schedule[] },
  at: Date,
): boolean {
  const t = at.getTime();
  if (Number.isNaN(t)) return true;
  if (obs.validFrom) {
    const from = Date.parse(obs.validFrom);
    if (!Number.isNaN(from) && t < from) return false;
  }
  if (obs.validTo) {
    const to = Date.parse(obs.validTo);
    if (!Number.isNaN(to) && t >= to) return false;
  }
  if (obs.schedule && obs.schedule.length > 0) {
    return obs.schedule.some((s) => scheduleOccursAt(s, at));
  }
  return true;
}

/**
 * Whether a kernel `Validity` is in effect at `at`: inside `[start, end)`, inside
 * one of `periods` when there are any, and not inside an `exceptions`
 * occurrence. `status` is never read. An exception only suppresses when it
 * definitely matches; an unevaluable exception is ignored, the same "never
 * suppress on missing data" rule `scheduleOccursAt` applies to periods.
 */
export function isValidityInEffectAt(validity: Validity, at: Date): boolean {
  const inWindow = isInEffectAt(
    { validFrom: validity.start, validTo: validity.end, schedule: validity.periods },
    at,
  );
  if (!inWindow) return false;
  return !(validity.exceptions ?? []).some((s) => scheduleStateAt(s, at) === "in");
}

const NEAR_DAYS = 7;
/** Time covered by the first transition scan, measured from the query instant. */
export const NEAR_SCHEDULE_MS = NEAR_DAYS * DAY_MS;

/**
 * Finds the next instant at which the aggregate schedule changes state. The
 * search is bounded to one leap-year horizon; a schedule with no evaluable
 * transition in that horizon returns null and therefore cannot manufacture a
 * routing lease. An optional inclusive epoch-millisecond limit can shorten
 * the search.
 */
export function nextScheduleTransition(
  schedules: Schedule[],
  at: Date,
  throughMs = Infinity,
): string | null {
  if (schedules.length === 0 || Number.isNaN(at.getTime())) return null;
  const scans: (Recurrence & { localDate: string; nextDay: number })[] = [];
  for (const schedule of schedules) {
    const rule = recurrence(schedule);
    // An unevaluable member is always treated as active in the aggregate.
    if (!rule) return null;
    let localDate: string;
    try {
      localDate = localDateInZone(at, rule.tz);
    } catch {
      return null;
    }
    const nextDay = rule.singleDay
      ? (Date.parse(rule.singleDay) - Date.parse(localDate)) / DAY_MS
      : -lookbackDays(rule.duration);
    scans.push({ ...rule, localDate, nextDay });
  }

  const candidates = new Set<number>();
  function collectThrough(lastDay: number) {
    for (const scan of scans) {
      const { tz, localDate, startTime, duration, startsOn } = scan;
      if (scan.nextDay > lastDay) continue;
      const through = scan.singleDay ? scan.nextDay : lastDay;
      for (let delta = scan.nextDay; delta <= through; delta++) {
        const day = addDaysLocal(localDate, delta);
        if (!startsOn(day)) continue;
        const start = zonedWallClockToInstant(tz, `${day}T${startTime}`);
        if (!start) continue;
        candidates.add(start.getTime());
        candidates.add(start.getTime() + duration);
      }
      scan.nextDay = scan.singleDay ? Infinity : lastDay + 1;
    }
  }

  let after = at.getTime();
  const year = at.getUTCFullYear();
  // Keep the full scan near Date.UTC's 0–99 remapping and expanded ISO years.
  if (year >= 102 && year <= 9997) {
    // With offsets under 24h, today's local midnight read as UTC is less than
    // two days behind at. Each wall-clock correction gives naive UTC minus
    // one offset, even across a skipped date. The first omitted day (+10)
    // therefore starts after at + 7 days, and its end cannot be earlier.
    collectThrough(NEAR_DAYS + 2);
    const cutoff = after + NEAR_SCHEDULE_MS;
    const near = firstTransition(scans, candidates, after, Math.min(cutoff, throughMs));
    if (near !== null || throughMs <= cutoff) return near;
    after = cutoff;
  }
  // Keep later endpoints from the first pass, including ends of long windows.
  collectThrough(366);
  return firstTransition(scans, candidates, after, throughMs);
}

function firstTransition(
  schedules: Recurrence[],
  candidates: Set<number>,
  fromExclusive: number,
  toInclusive: number,
): string | null {
  const ordered = [...candidates].filter((v) => v > fromExclusive && v <= toInclusive);
  for (const candidate of ordered.sort((a, b) => a - b)) {
    const before = schedules.some(
      (schedule) => stateAt(schedule, new Date(candidate - 1)) !== "out",
    );
    const after = schedules.some((schedule) => stateAt(schedule, new Date(candidate)) !== "out");
    if (before !== after) return new Date(candidate).toISOString();
  }
  return null;
}
