import type { CatalogFeed } from "@openconditions/ingest-framework";
import { answerKeys, requestDigest } from "../acquisition/execution.js";
import type { Transfers } from "../authority/spent.js";
import type { PollCosts, Spread } from "./measured.js";
import type { TransferEvidence, TrialSample } from "./sizing.js";

/**
 * A replacement reader must measure its own work. The transfers of unchanged
 * inputs still count, even across a new review of a different endpoint or a
 * trial that failed in between. `recent` is what earlier polls transferred: a
 * trial may decode files from memory that only a failed one requested.
 */
export function transferPeaks(
  feed: CatalogFeed,
  current: Transfers,
  prior?: TransferEvidence,
  recent: PollCosts["byRole"] = {},
): Transfers {
  const byRole = { ...current.byRole };
  const keys = answerKeys(feed);
  const earlier = [
    ...Object.entries(prior?.transfers.byRole ?? {}),
    ...Object.entries(recent).map(
      ([role, { bytes, requests, ...part }]) =>
        [role, { ...part, bytes: bytes.high, requests: requests.high }] as const,
    ),
  ];
  for (const [role, before] of earlier) {
    if (keys[role] !== before.key) continue;
    const part = byRole[role];
    byRole[role] = part
      ? {
          key: part.key,
          cadenceSec: Math.min(part.cadenceSec, before.cadenceSec),
          requests: Math.max(part.requests, before.requests),
          bytes: Math.max(part.bytes, before.bytes),
        }
      : before;
  }
  // Common work cannot be attributed to an individual endpoint.
  const common = prior?.requestDigest === requestDigest(feed) ? prior.transfers : undefined;
  return {
    commonBytes: Math.max(current.commonBytes, common?.commonBytes ?? 0),
    commonRequests: Math.max(current.commonRequests, common?.commonRequests ?? 0),
    byRole,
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
  transfers = sample?.transfers,
) {
  const runs = 86400 / cadenceSec;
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
      if (intervals.size && !intervals.has(role)) continue;
      const qualified = transfers?.byRole[role];
      const recent = measured?.byRole?.[role];
      // During promotion the window can still end with the old request.
      const observed = qualified && recent?.key !== qualified.key ? undefined : recent;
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
      transfers?.commonBytes,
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
