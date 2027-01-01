import type { Transfers } from "../authority/spent.js";
import type { PollCosts, Spread } from "./measured.js";
import type { TrialSample } from "./sizing.js";

/** A slow role may fall due on a different poll from the peak of any other role. */
export function slowPeaks(readings: Transfers["slow"][]): Transfers["slow"] {
  const peaks: Transfers["slow"] = Object.create(null);
  for (const reading of readings)
    for (const [role, part] of Object.entries(reading)) {
      const prior = peaks[role];
      peaks[role] = prior
        ? {
            cadenceSec: Math.min(part.cadenceSec, prior.cadenceSec),
            requests: Math.max(part.requests, prior.requests),
            bytes: Math.max(part.bytes, prior.bytes),
          }
        : part;
    }
  return peaks;
}

export function transferPeaks(current: Transfers, prior?: Transfers): Transfers {
  if (!prior) return current;
  return {
    fastBytes: Math.max(current.fastBytes, prior.fastBytes),
    fastRequests: Math.max(current.fastRequests, prior.fastRequests),
    slow: slowPeaks([current.slow, prior.slow]),
  };
}

const maximum = (a?: number, b?: number) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

/** Keep the observed window and the last qualified peak. Never count the same poll twice. */
export function recurringCosts(
  cadenceSec: number,
  measured?: PollCosts,
  sample?: TrialSample,
  schedule?: string | null,
) {
  const runs = 86400 / cadenceSec;
  const transfers = sample?.transfers;
  const slow = slowPeaks([measured?.slow ?? {}, transfers?.slow ?? {}]);
  // The byte peaks survive timer changes. Price them at the approved endpoint
  // intervals (scheduleKey), even before the next slow answer arrives.
  const intervals = new Map<string, number>();
  for (const pair of schedule?.split(";")[0]?.split(",") ?? []) {
    const [role, seconds] = pair.split("=");
    if (role && Number(seconds) > 0) intervals.set(role, Number(seconds));
  }
  const transfer = (kind: "bytes" | "requests", fast?: Spread, peak?: number) => {
    const high = maximum(fast?.high, peak);
    if (high === undefined) return undefined;
    let extra = 0;
    for (const [role, part] of Object.entries(slow)) {
      extra += (86400 / (intervals.get(role) ?? part.cadenceSec)) * part[kind];
    }
    return {
      low: (fast?.low ?? 0) * runs,
      ...(fast ? { expected: fast.mean * runs + extra } : {}),
      high: high * runs + extra,
    };
  };
  return {
    downloads: transfer(
      "bytes",
      measured?.fastBytes ?? measured?.receivedBytes,
      transfers?.fastBytes ?? sample?.bytes,
    ),
    requests: transfer(
      "requests",
      measured?.fastRequests ?? measured?.requests,
      transfers?.fastRequests,
    ),
    wal: maximum(measured?.walBytes?.high, sample?.wal),
    cpuMs: maximum(measured?.cpuMs, sample?.cpuMs),
    peakMemoryBytes: maximum(measured?.peakMemoryBytes, sample?.peakMemoryBytes),
  };
}
