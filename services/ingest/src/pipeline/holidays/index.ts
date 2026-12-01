import { createHash } from "node:crypto";
import rawCalendarData from "./calendar-data.json" with { type: "json" };

export interface HolidayCalendarDataset {
  readonly upstream: string;
  readonly upstreamVersion: string;
  readonly license: string;
  readonly observed: boolean;
  readonly yearRange: readonly [number, number];
  readonly categoryOverrides: Readonly<Record<string, readonly string[]>>;
  readonly dataHash: string;
  readonly calendars: Readonly<Record<string, readonly string[]>>;
}

const dataset = rawCalendarData as unknown as HolidayCalendarDataset;

const CALENDAR_SETS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(dataset.calendars).map(([code, dates]) => [code, new Set(dates)]),
);

const [MIN_YEAR, MAX_YEAR] = dataset.yearRange;

export const HOLIDAY_DATASET_META = {
  upstream: dataset.upstream,
  upstreamVersion: dataset.upstreamVersion,
  license: dataset.license,
  observed: dataset.observed,
  yearRange: dataset.yearRange,
  dataHash: dataset.dataHash,
} as const;

export type HolidayOverrides = ReadonlyMap<string, string>;

/**
 * Parse optional `OPENCONDITIONS_HOLIDAY_OVERRIDES` environment variable safely
 * outside `isOsmRegion` so a malformed entry never breaks region validation,
 * record binding, or graph activation.
 *
 * Accepts either:
 *   - JSON object: `{"de-by":"DE-BY","my-source":"GB-SCT"}`
 *   - Comma-separated pairs: `de-by=DE-BY,my-source=GB-SCT`
 *
 * Unknown calendar codes or malformed entries are ignored per key (fail-closed
 * for that key) and reported via optional `onWarning`.
 */
export function parseHolidayOverrides(
  raw: string | undefined,
  onWarning?: (message: string) => void,
): HolidayOverrides {
  const result = new Map<string, string>();
  if (!raw) return result;
  const trimmed = raw.trim();
  if (!trimmed) return result;

  const entries: Array<[string, unknown]> = [];
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          entries.push([k, v]);
        }
      } else {
        onWarning?.("OPENCONDITIONS_HOLIDAY_OVERRIDES must be a JSON object or key=CODE pairs");
        return result;
      }
    } catch {
      onWarning?.("OPENCONDITIONS_HOLIDAY_OVERRIDES contains invalid JSON; ignoring overrides");
      return result;
    }
  } else {
    for (const part of trimmed.split(",")) {
      const item = part.trim();
      if (!item) continue;
      const eq = item.indexOf("=");
      if (eq <= 0 || eq === item.length - 1) {
        onWarning?.(`Ignoring malformed holiday override entry: "${item}"`);
        continue;
      }
      entries.push([item.slice(0, eq).trim(), item.slice(eq + 1).trim()]);
    }
  }

  for (const [rawKey, rawCode] of entries) {
    const key = rawKey.trim();
    if (!key) continue;
    if (typeof rawCode !== "string") {
      onWarning?.(`Ignoring non-string holiday override for "${key}"`);
      continue;
    }
    const code = rawCode.trim().toUpperCase();
    if (!CALENDAR_SETS.has(code)) {
      onWarning?.(`Ignoring unknown holiday calendar code "${code}" for "${key}"`);
      continue;
    }
    result.set(key, code);
  }

  return result;
}

/**
 * Deterministic fingerprint covering the committed holiday dataset and any
 * active operator override map. Stored on `sensor_typical_baseline` so
 * calendar upgrades or override edits trigger an automatic refresh.
 */
export function holidayCalendarFingerprint(overrides?: HolidayOverrides): string {
  if (!overrides || overrides.size === 0) {
    return dataset.dataHash;
  }
  const sorted = [...overrides.entries()].sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(dataset.dataHash)
    .update("\0")
    .update(JSON.stringify(sorted))
    .digest("hex");
}

export interface HolidayJurisdictionInput {
  readonly country?: string | null;
  readonly subdivision?: string | null;
  readonly source?: string | null;
  readonly region?: string | null;
  readonly overrides?: HolidayOverrides;
}

/**
 * Resolve a jurisdiction key present in `calendar-data.json`, or `null`
 * (fail-closed — no holiday adjustment).
 *
 * Resolution order:
 *   1. Explicit override matching `source`
 *   2. Explicit override matching `region`
 *   3. `${COUNTRY}-${SUBDIVISION}` (accepts either bare `"BY"` or `"DE-BY"`)
 *   4. `${COUNTRY}`
 *   5. `null`
 */
export function resolveHolidayJurisdiction(input: HolidayJurisdictionInput): string | null {
  const { overrides, source, region } = input;
  if (overrides) {
    if (source) {
      const hit = overrides.get(source);
      if (hit && CALENDAR_SETS.has(hit)) return hit;
    }
    if (region) {
      const hit = overrides.get(region);
      if (hit && CALENDAR_SETS.has(hit)) return hit;
    }
  }

  const country = input.country?.trim().toUpperCase() || null;
  if (!country) return null;

  const rawSub = input.subdivision?.trim().toUpperCase() || null;
  if (rawSub) {
    const prefixed = rawSub.startsWith(`${country}-`) ? rawSub : `${country}-${rawSub}`;
    if (CALENDAR_SETS.has(prefixed)) return prefixed;
  }

  if (CALENDAR_SETS.has(country)) return country;
  return null;
}

export function isSupportedHolidayDate(localDateIso: string): boolean {
  const year = Number.parseInt(localDateIso.slice(0, 4), 10);
  return Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR;
}

export function isPublicHoliday(jurisdictionKey: string | null, localDateIso: string): boolean {
  if (!jurisdictionKey) return false;
  if (!isSupportedHolidayDate(localDateIso)) return false;
  const set = CALENDAR_SETS.get(jurisdictionKey);
  return set ? set.has(localDateIso) : false;
}

/**
 * Return all public holiday dates (ISO `YYYY-MM-DD`) for `jurisdictionKey`
 * within `[fromDateIso, toDateIso]` (inclusive). Returns `[]` when unknown or
 * outside the dataset's supported year range.
 */
export function getHolidayDatesInRange(
  jurisdictionKey: string | null,
  fromDateIso: string,
  toDateIso: string,
): string[] {
  if (!jurisdictionKey) return [];
  const dates = dataset.calendars[jurisdictionKey];
  if (!dates || dates.length === 0) return [];
  const out: string[] = [];
  for (const d of dates) {
    if (d >= fromDateIso && d <= toDateIso) {
      out.push(d);
    }
  }
  return out;
}

export function listHolidayJurisdictions(): string[] {
  return [...CALENDAR_SETS.keys()];
}

export interface LocalTimeParts {
  readonly localDate: string; // YYYY-MM-DD
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
  readonly dow: number; // 0 = Sunday .. 6 = Saturday
  readonly hour: number; // 0..23
  readonly minute: number; // 0..59
  readonly offsetMinutes: number; // local - UTC in minutes (e.g. +60 for CET, +330 for IST)
  readonly isFractionalHourOffset: boolean;
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat | null>();

function getFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (FORMATTER_CACHE.has(timeZone)) {
    return FORMATTER_CACHE.get(timeZone) ?? null;
  }
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    FORMATTER_CACHE.set(timeZone, fmt);
    return fmt;
  } catch {
    FORMATTER_CACHE.set(timeZone, null);
    return null;
  }
}

/**
 * Decompose `at` into local calendar date, day-of-week (0=Sun..6=Sat), local
 * hour/minute, and UTC offset in minutes for an IANA `timeZone`.
 * Returns `null` if `timeZone` is invalid or `at` is not a valid date.
 */
export function localTimeInTimezone(at: Date, timeZone: string): LocalTimeParts | null {
  if (!Number.isFinite(at.getTime())) return null;
  const fmt = getFormatter(timeZone);
  if (!fmt) return null;

  const parts = fmt.formatToParts(at);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number.parseInt(p.value, 10);
    else if (p.type === "month") month = Number.parseInt(p.value, 10);
    else if (p.type === "day") day = Number.parseInt(p.value, 10);
    else if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
    else if (p.type === "second") second = Number.parseInt(p.value, 10);
  }

  const localAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const actualUtcSecMs = Math.floor(at.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((localAsUtcMs - actualUtcSecMs) / 60_000);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const localDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    localDate,
    year,
    month,
    day,
    dow,
    hour,
    minute,
    offsetMinutes,
    isFractionalHourOffset: Math.abs(offsetMinutes) % 60 !== 0,
  };
}

/**
 * True if the timezone has a non-whole-hour UTC offset (e.g. `Asia/Kolkata`
 * +05:30 or `Australia/Adelaide` +09:30) at the given instant. Hourly UTC
 * rollups cannot map cleanly 1:1 to local hour buckets in those zones, so
 * callers fail-closed.
 */
export function isFractionalHourTimezone(timeZone: string, at: Date = new Date()): boolean {
  const parts = localTimeInTimezone(at, timeZone);
  return parts === null ? true : parts.isFractionalHourOffset;
}

/**
 * Compute the UTC instant of the next local-hour boundary after `at` in a
 * whole-hour timezone, plus an optional grace period (default 5 minutes) to
 * prevent anomaly flickering across `:00` sweep boundaries.
 */
export function nextLocalHourValidUntil(at: Date, timeZone: string, graceMs = 5 * 60_000): Date {
  const parts = localTimeInTimezone(at, timeZone);
  if (!parts) {
    return new Date(at.getTime() + 60 * 60_000 + graceMs);
  }
  const minutesRemaining = 60 - parts.minute;
  const flooredMinuteMs = Math.floor(at.getTime() / 60_000) * 60_000;
  return new Date(flooredMinuteMs + minutesRemaining * 60_000 + graceMs);
}
