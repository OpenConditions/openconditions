import type { CatalogFeed } from "@openconditions/ingest-framework";
import { answerKeys, requestDigest } from "../acquisition/execution.js";
import type { RoleTransfer, Transfers } from "../authority/spent.js";
import type { PollCosts, Spread } from "./measured.js";
import type { TrialSample } from "./sizing.js";

/**
 * What a measured poll transferred, endpoint by endpoint. One that answered
 * without a body, or was not asked since its last answer is held, counts as it was when it
 * last sent one: lately (`recent`), or to the measurement before (`prior`).
 */
export function trialTransfers(
  feed: CatalogFeed,
  current: Transfers,
  prior?: Pick<TrialSample, "requestDigest" | "transfers">,
  recent: PollCosts["byRole"] = {},
): Transfers {
  const byRole: Transfers["byRole"] = {};
  for (const [role, key] of Object.entries(answerKeys(feed))) {
    const lately = recent[role];
    const known = [
      current.byRole[role],
      lately && { ...lately, bytes: lately.bytes.high, requests: lately.requests.high },
      prior?.transfers.byRole[role],
    ].filter((part): part is RoleTransfer => part?.key === key);
    const part = known.find(({ bytes }) => bytes > 0) ?? known[0];
    if (part) byRole[role] = part;
  }
  // Common work cannot be attributed to an individual endpoint.
  const common = prior?.requestDigest === requestDigest(feed) ? prior.transfers : undefined;
  return {
    commonBytes: current.commonBytes || (common?.commonBytes ?? 0),
    commonRequests: current.commonRequests || (common?.commonRequests ?? 0),
    byRole,
  };
}

/**
 * What a feed's polls come to in a day. The poll history tells it. What that does
 * not reach back to, or only saw answered without a body, is known from the trial.
 */
export function recurringCosts(
  cadenceSec: number,
  measured?: PollCosts,
  sample?: Partial<TrialSample>,
  schedule?: string | null,
  transfers = sample?.transfers,
) {
  const runs = 86400 / cadenceSec;
  const roles = new Set([
    ...Object.keys(measured?.byRole ?? {}),
    ...Object.keys(transfers?.byRole ?? {}),
  ]);
  // Transfers survive timer changes. Price them at the approved endpoint
  // intervals (scheduleKey), even before the next answer arrives.
  const intervals = new Map<string, number>();
  for (const pair of schedule?.split(";")[0]?.split(",") ?? []) {
    const [role, seconds] = pair.split("=");
    if (role && Number(seconds) > 0) intervals.set(role, Number(seconds));
  }
  const transfer = (kind: "bytes" | "requests", common?: Spread, once?: number) => {
    if (common === undefined && once === undefined) return undefined;
    let low = (common?.low ?? 0) * runs;
    let expected = (common?.mean ?? once ?? 0) * runs;
    let high = (common?.high || (once ?? 0)) * runs;
    for (const role of roles) {
      if (intervals.size && !intervals.has(role)) continue;
      const trial = transfers?.byRole[role];
      const recent = measured?.byRole?.[role];
      // The window can still end with an earlier request of this endpoint.
      const observed = trial && recent?.key !== trial.key ? undefined : recent;
      const interval =
        intervals.get(role) ?? observed?.cadenceSec ?? trial?.cadenceSec ?? cadenceSec;
      const rate = 86400 / interval;
      const range = observed?.[kind];
      const before = trial?.[kind] ?? 0;
      low += (range?.low ?? 0) * rate;
      expected += (range?.mean ?? before) * rate;
      high += (range?.high || before) * rate;
    }
    return { low, expected, high };
  };
  const wal = measured?.walBytes;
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
    /** Of one poll: the most it took lately, and what it takes on average. */
    wal: wal?.high ?? sample?.wal,
    walMean: wal?.mean ?? sample?.wal,
    cpuMs: measured?.cpuMs ?? sample?.cpuMs,
    cpuMsMean: measured?.cpuMsMean ?? sample?.cpuMs,
    peakMemoryBytes: measured?.peakMemoryBytes ?? sample?.peakMemoryBytes,
  };
}
