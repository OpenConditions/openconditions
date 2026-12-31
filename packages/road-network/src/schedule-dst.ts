import { localDateInZone, localTimeInZone, zonedWallClockToInstant } from "@openconditions/model";

const ICAL_BY_UTC_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const DAY_MS = 86_400_000;

function addLocalDays(date: string, delta: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

export function fmtHhMm(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const DST_TRANSITION_DAYS_CACHE = new Map<string, string[]>();

function localMidnightInstant(tz: string, date: string): number | null {
  return zonedWallClockToInstant(tz, `${date}T00:00:00`)?.getTime() ?? null;
}

function utcOffsetMinutesAt(tz: string, date: string): number | null {
  const t = localMidnightInstant(tz, date);
  if (t === null) return null;
  const naive = Date.parse(`${date}T00:00:00Z`);
  return Math.round((naive - t) / 60_000);
}

/**
 * Local calendar dates in `year` on which `tz` changes UTC offset (DST spring/
 * autumn transitions). Cached per `(tz, year)`.
 */
function dstTransitionDays(tz: string, year: number): string[] {
  const cacheKey = `${tz}|${year}`;
  const cached = DST_TRANSITION_DAYS_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const days: string[] = [];
  for (let month = 1; month <= 12; month++) {
    const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const end = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
    const oStart = utcOffsetMinutesAt(tz, start);
    const oEnd = utcOffsetMinutesAt(tz, end);
    if (oStart === null || oEnd === null || oStart === oEnd) continue;

    // Binary search for the transition day inside [start, end).
    let lo = 0;
    let hi = Math.round(
      (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS,
    );
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const oMid = utcOffsetMinutesAt(tz, addLocalDays(start, mid));
      if (oMid === oStart) lo = mid;
      else hi = mid;
    }
    days.push(addLocalDays(start, lo));
  }
  DST_TRANSITION_DAYS_CACHE.set(cacheKey, days);
  return days;
}

function isAmbiguousLocalInstant(tz: string, instantMs: number): boolean {
  const wall = localTimeInZone(new Date(instantMs), tz);
  const date = localDateInZone(new Date(instantMs), tz);
  for (const delta of [-3_600_000, 3_600_000, -1_800_000, 1_800_000]) {
    const probe = new Date(instantMs + delta);
    if (localDateInZone(probe, tz) === date && localTimeInZone(probe, tz) === wall) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a recurring local wall-clock window `[startMins, endMins)` on `days`
 * crosses, starts inside, or ends inside a DST transition in `tz` within
 * `[validStartIso, validEndIso]` (or across a representative year when either
 * bound is absent). Fixed-duration `Schedule` evaluation cannot match wall-
 * clock endpoints across such a transition without drifting by an hour.
 */
export function scheduleWindowCrossesDst(
  tz: string,
  startMins: number,
  endMins: number,
  days: readonly string[],
  validStartIso?: string,
  validEndIso?: string,
): boolean {
  const daySet = new Set(days);
  const startMs = validStartIso !== undefined ? Date.parse(validStartIso) : Number.NaN;
  const endMs = validEndIso !== undefined ? Date.parse(validEndIso) : Number.NaN;
  const hasStart = Number.isFinite(startMs);
  const hasEnd = Number.isFinite(endMs);

  if (hasStart && hasEnd && startMs >= endMs) return false;

  const startDate = hasStart ? localDateInZone(new Date(startMs), tz) : undefined;
  const endDate = hasEnd ? localDateInZone(new Date(endMs), tz) : undefined;

  const overnight = endMins <= startMins;
  const nominalMins = overnight ? 24 * 60 - startMins + endMins : endMins - startMins;
  const startWall = `${fmtHhMm(startMins)}:00`;
  const endWall = endMins < 24 * 60 ? `${fmtHhMm(endMins)}:00` : "00:00:00";

  let baseYear: number;
  let lastYear: number;
  if (startDate !== undefined && endDate !== undefined) {
    baseYear = Number(startDate.slice(0, 4)) - (overnight ? 1 : 0);
    lastYear = Math.min(Number(endDate.slice(0, 4)), baseYear + 7);
  } else if (startDate !== undefined) {
    baseYear = Number(startDate.slice(0, 4)) - (overnight ? 1 : 0);
    lastYear = baseYear + 6;
  } else if (endDate !== undefined) {
    lastYear = Number(endDate.slice(0, 4));
    baseYear = lastYear - 6;
  } else {
    baseYear = 2026;
    lastYear = 2032;
  }

  for (let year = baseYear; year <= lastYear; year++) {
    for (const transDay of dstTransitionDays(tz, year)) {
      const candidates = overnight ? [addLocalDays(transDay, -1), transDay] : [transDay];
      for (const occDay of candidates) {
        const dow = ICAL_BY_UTC_DAY[new Date(`${occDay}T00:00:00Z`).getUTCDay()];
        if (dow === undefined || !daySet.has(dow)) continue;

        const tStart = zonedWallClockToInstant(tz, `${occDay}T${startWall}`);
        const endOccDay = overnight || endMins === 24 * 60 ? addLocalDays(occDay, 1) : occDay;
        const tEnd = zonedWallClockToInstant(tz, `${endOccDay}T${endWall}`);
        if (tStart === null || tEnd === null) {
          if (startDate !== undefined && endOccDay < startDate) continue;
          if (endDate !== undefined && occDay > endDate) continue;
          return true;
        }

        // Check overlap against actual [startMs, endMs) instants so overnight
        // occurrences starting the evening before validStartIso are included.
        const effEndMs = Math.max(tEnd.getTime(), tStart.getTime() + nominalMins * 60_000);
        if (hasStart && effEndMs <= startMs) continue;
        if (hasEnd && tStart.getTime() >= endMs) continue;

        // Spring-forward gap: wall clock shifted past the non-existent hour.
        if (localTimeInZone(tStart, tz) !== startWall) return true;
        if (localTimeInZone(tEnd, tz) !== endWall) return true;

        // Elapsed duration diverges from nominal wall-clock span across DST.
        if (Math.round((tEnd.getTime() - tStart.getTime()) / 60_000) !== nominalMins) return true;

        // Autumn fold: start or end falls on a repeated local hour.
        if (isAmbiguousLocalInstant(tz, tStart.getTime())) return true;
        if (isAmbiguousLocalInstant(tz, tEnd.getTime())) return true;
      }
    }
  }
  return false;
}
