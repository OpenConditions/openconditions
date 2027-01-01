import { plannedBy } from "@openconditions/importer-contract";
import { type CatalogFeed, punElapsedMs } from "@openconditions/ingest-framework";
import type { Transfers } from "../authority/spent.js";
import { slotOf } from "../domains.js";
import { LARGE_BYTES } from "../importers/lanes.js";
import type { Capacity } from "./limits.js";

export const MIB = 2 ** 20;
/** Leave a separate allocation for vacuum, checkpoint spill and rebuilding indexes. */
export const maintenanceOf = (capacity: Capacity) =>
  capacity.maintenanceBytes ?? Math.ceil((capacity.databaseBytes ?? 0) / 20);

/** Do not spend another day's disk while hourly closure is stuck. Normal lateness is six hours. */
export const MAX_FRONTIER_AGE_SEC = 24 * 3600;

function declaredBytes(feed: CatalogFeed) {
  return plannedBy(slotOf(feed), feed)?.totalBytes ?? feed.acquisitionLimits?.bytes;
}

export function largeSource(feed: CatalogFeed, received = 0) {
  const slot = slotOf(feed);
  return (
    feed.accessMode !== "on_demand" &&
    (slot.kind === "measurements" ||
      (slot.lane ?? "small") !== "small" ||
      Math.max(
        received,
        declaredBytes(feed) ?? 0,
        ...Object.values(feed.endpoints).map((e) => e.maxResponseBytes ?? 0),
      ) >= LARGE_BYTES)
  );
}

/** Intersect the feed and the reader's aggregate limits. Use defaults only for undeclared work. */
export function trialLimits(feed: CatalogFeed) {
  const slot = slotOf(feed);
  const plan = plannedBy(slot, feed);
  const limits = feed.acquisitionLimits;
  const deadlineSec =
    slot.delivery === "generation" && process.env["OPENCONDITIONS_PUN_TIMEOUT_MS"]
      ? punElapsedMs(process.env) / 1000
      : plan?.timeoutSec;
  const bound = (a: number | undefined, b: number | undefined, fallback: number) =>
    a === undefined ? (b ?? fallback) : Math.min(a, b ?? a);
  return {
    requests: bound(plan?.requests, limits?.requests, 512),
    bytes: bound(plan?.totalBytes, limits?.bytes, 512 * MIB),
    deadlineSec: bound(deadlineSec, limits?.deadlineSec, 300),
  };
}

/**
 * Planning allowances, not measured compression ratios. Hold the input, two copies
 * of expanded rows (staging and spill), WAL and another batch until the next check.
 * A measured worst publication can only raise these floors.
 */
export function workingSet(input: number, wal = 0) {
  const batch = Math.max(64 * 1024, input);
  const expanded = 2 * batch;
  const stageBytes = batch + 2 * expanded;
  const walBytes = Math.max(expanded, wal);
  const growthBytes = expanded;
  return { stageBytes, walBytes, growthBytes, total: stageBytes + walBytes + growthBytes };
}

export interface TrialSample {
  /** Which requests, including the provider accounts, the transfer peaks came from. */
  requestDigest: string;
  transfers: Transfers;
  coldBytes: number;
  growthBytes: number;
  bytes: number;
  wal: number;
  outputs: number;
  cadenceSec: number;
  durationMs: number;
  cpuMs?: number;
  peakMemoryBytes?: number;
}

/** What of a measurement outlives its reader and its seven days: what the same requests transferred. */
export type TransferEvidence = Pick<TrialSample, "requestDigest" | "transfers" | "coldBytes">;

export interface Qualification {
  generation: number;
  epoch: number;
  execution: string;
  schedule: string;
  role: string;
  state: "failed" | "running" | "qualified";
  sample?: TrialSample;
  /** In place of a sample, from the last one there was. It qualifies nothing. */
  evidence?: TransferEvidence;
}
