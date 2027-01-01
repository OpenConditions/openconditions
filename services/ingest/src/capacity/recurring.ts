import type { Transfers } from "../authority/spent.js";
import type { PollCosts, Spread } from "./measured.js";
import type { TrialSample } from "./sizing.js";

/** Peaks of different endpoints can occur on different polls. */
function rolePeaks(readings: Transfers["byRole"][]): Transfers["byRole"] {
  const peaks: Transfers["byRole"] = Object.create(null);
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
    commonBytes: Math.max(current.commonBytes, prior.commonBytes),
    commonRequests: Math.max(current.commonRequests, prior.commonRequests),
    byRole: rolePeaks([current.byRole, prior.byRole]),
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
  const roles = new Set([
    ...Object.keys(measured?.byRole ?? {}),
    ...Object.keys(transfers?.byRole ?? {}),
  ]);
  // The byte peaks survive timer changes. Price them at the approved endpoint
  // intervals (scheduleKey), even before the next answer arrives.
  const intervals = new Map<string, number>();
  for (const pair of schedule?.split(";")[0]?.split(",") ?? []) {
    const [role, seconds] = pair.split("=");
    if (role && Number(seconds) > 0) intervals.set(role, Number(seconds));
  }
  const transfer = (kind: "bytes" | "requests", common?: Spread, peak?: number) => {
    const shared = maximum(common?.high, peak);
    if (shared === undefined) return undefined;
    let low = (common?.low ?? 0) * runs;
    let expected = common && common.mean * runs;
    let high = shared * runs;
    for (const role of roles) {
      const observed = measured?.byRole?.[role];
      const qualified = transfers?.byRole[role];
      const interval =
        intervals.get(role) ?? observed?.cadenceSec ?? qualified?.cadenceSec ?? cadenceSec;
      const rate = 86400 / interval;
      const range = observed?.[kind];
      low += (range?.low ?? 0) * rate;
      expected = expected !== undefined && range ? expected + range.mean * rate : undefined;
      high += Math.max(range?.high ?? 0, qualified?.[kind] ?? 0) * rate;
    }
    return { low, ...(expected === undefined ? {} : { expected }), high };
  };
  return {
    downloads: transfer(
      "bytes",
      measured?.commonBytes ?? measured?.receivedBytes,
      transfers?.commonBytes ?? sample?.bytes,
    ),
    requests: transfer(
      "requests",
      measured?.commonRequests ?? measured?.requests,
      transfers?.commonRequests,
    ),
    wal: maximum(measured?.walBytes?.high, sample?.wal),
    cpuMs: maximum(measured?.cpuMs, sample?.cpuMs),
    peakMemoryBytes: maximum(measured?.peakMemoryBytes, sample?.peakMemoryBytes),
  };
}
