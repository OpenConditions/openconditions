const WALL_CLOCK_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/**
 * One formatter per zone: building one costs native memory that a feed of
 * tens of thousands of local timestamps would otherwise multiply.
 */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function partsAt(timeZone: string, epochMs: number): WallClockParts {
  let fmt = FORMATTERS.get(timeZone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    FORMATTERS.set(timeZone, fmt);
  }
  const parts: WallClockParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    switch (p.type) {
      case "year":
        parts.year = Number(p.value);
        break;
      case "month":
        parts.month = Number(p.value);
        break;
      case "day":
        parts.day = Number(p.value);
        break;
      case "hour":
        parts.hour = Number(p.value) % 24;
        break;
      case "minute":
        parts.minute = Number(p.value);
        break;
      case "second":
        parts.second = Number(p.value);
        break;
    }
  }
  return parts;
}

// Bound both the number and length of feed-supplied names, including case variants.
const KNOWN_TIME_ZONES = new Set<string>();
const MAX_CACHED_ZONES = 64;
const MAX_CACHED_ZONE_LENGTH = 64;

/** Whether `timeZone` is an IANA zone this runtime can evaluate. */
export function isKnownTimeZone(timeZone: string): boolean {
  const cacheable = typeof timeZone === "string" && timeZone.length <= MAX_CACHED_ZONE_LENGTH;
  if (cacheable && KNOWN_TIME_ZONES.has(timeZone)) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return false;
  }
  if (cacheable) {
    if (KNOWN_TIME_ZONES.size >= MAX_CACHED_ZONES) {
      const oldest = KNOWN_TIME_ZONES.values().next().value;
      if (oldest !== undefined) KNOWN_TIME_ZONES.delete(oldest);
    }
    KNOWN_TIME_ZONES.add(timeZone);
  }
  return true;
}

/** `YYYY-MM-DD` of the instant `at` as seen on a wall clock in `timeZone`. */
export function localDateInZone(at: Date, timeZone: string): string {
  const p = partsAt(timeZone, at.getTime());
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** `HH:mm:ss` of the instant `at` as seen on a wall clock in `timeZone`. */
export function localTimeInZone(at: Date, timeZone: string): string {
  const p = partsAt(timeZone, at.getTime());
  return [p.hour, p.minute, p.second].map((n) => String(n).padStart(2, "0")).join(":");
}

/**
 * Converts a local wall-clock string (`YYYY-MM-DDTHH:mm[:ss]`) in `timeZone`
 * to an absolute instant. Two-pass offset correction handles DST; returns
 * `null` for an unparseable string, an invalid calendar date, or an unknown
 * zone. A non-existent local time (spring-forward gap) resolves to the
 * instant after the gap rather than failing.
 */
export function zonedWallClockToInstant(timeZone: string, wallClock: string): Date | null {
  const m = wallClock.match(WALL_CLOCK_PATTERN);
  if (!m) return null;
  const [, year, month, day, hour, minute, second] = m;
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined
  ) {
    return null;
  }
  const want = {
    year: +year,
    month: +month,
    day: +day,
    hour: +hour,
    minute: +minute,
    second: +(second ?? 0),
  };
  if (want.hour > 23 || want.minute > 59 || want.second > 59) return null;
  const naive = Date.UTC(want.year, want.month - 1, want.day, want.hour, want.minute, want.second);
  const d = new Date(naive);
  if (
    d.getUTCFullYear() !== want.year ||
    d.getUTCMonth() + 1 !== want.month ||
    d.getUTCDate() !== want.day
  ) {
    return null;
  }
  let guess = naive;
  try {
    for (let i = 0; i < 3; i++) {
      const p = partsAt(timeZone, guess);
      const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      if (asUtc === naive) break;
      const next = guess + (naive - asUtc);
      // A time in a spring gap oscillates between the offsets on
      // either side. Keep the later of the two instants in either zone.
      guess = i === 2 ? Math.max(guess, next) : next;
    }
  } catch {
    return null;
  }
  return new Date(guess);
}
