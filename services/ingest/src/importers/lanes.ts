import { totalmem } from "node:os";
import type { InvocationLimits, Lane } from "@openconditions/importer-contract";
import { heapShare } from "../heap.js";

/** How many children a lane keeps, how many of them work at once, and the heap of each. */
export interface LaneSize {
  children: number;
  active: number;
  /** How many of the active ones only an invocation someone waits for may use. */
  reserved?: number;
  heapMb: number;
}

export type LaneLayout = Readonly<Record<Lane, LaneSize>>;

const MB = 1024 * 1024;

/** Each lane's share of the memory all readers may take together. */
const SHARE = { large: 0.6, stream: 0.24, small: 0.16 };

/** The least heap a lane's child is given, whatever the machine. */
const LEAST_MB = { large: 512, stream: 256, small: 96 };

/** The readers' part of the container's memory, unless the operator sets it. */
const DEFAULT_PART = 0.35;

/** The heap a decode may take for each byte it reads: JSON and XML trees reach half of this. */
const HEAP_PER_BYTE = 16;

/**
 * Work that reads this much is large on any machine: a national register of
 * the size (IRVE's 133 MB CSV, BNetzA's 55 MB CSV) turns into hundreds of MB of
 * drafts on the service's own heap, whatever its reader's holds.
 */
export const LARGE_BYTES = 16 * MB;

/**
 * The memory all readers together may use for their heaps, in MB:
 * `OPENCONDITIONS_IMPORTER_MEMORY_MB`; unset, a fixed part of the container's
 * limit, else of the machine's memory.
 */
export function importerMemoryMb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_IMPORTER_MEMORY_MB"];
  const mb = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  if (Number.isSafeInteger(mb) && mb > 0) return mb;
  const limit = process.constrainedMemory();
  const total = totalmem();
  return Math.floor(((limit > 0 && limit < total ? limit : total) / MB) * DEFAULT_PART);
}

/**
 * Splits the readers' memory over the lanes so that every child each lane may
 * keep, idle ones included, fits it at once.
 */
export function laneLayout(memoryMb = importerMemoryMb()): LaneLayout {
  const lane = (name: Lane, children: number, active: number, reserved = 0): LaneSize => ({
    children,
    active,
    reserved,
    heapMb: Math.max(LEAST_MB[name], Math.floor((memoryMb * SHARE[name]) / children)),
  });
  return {
    small: lane("small", 4, 3, 1),
    large: lane("large", 1, 1),
    stream: lane("stream", 1, 1),
  };
}

/**
 * The one rule of what is large: work that reads `bytes` which a small child's
 * heap could not hold, or whose drafts weigh on the service's own.
 */
export function isLarge(bytes: number, layout: LaneLayout): boolean {
  return bytes >= LARGE_BYTES || bytes * HEAP_PER_BYTE > layout.small.heapMb * MB;
}

/**
 * An invocation's limits as far as this process has room for what comes of it,
 * which stays on its own heap until it is written: two fifths of that for the one
 * large piece of work there is at a time, a fifth for any other, and a sixteenth
 * beside it for each opaque artifact.
 *
 * The largest register there is, IRVE with 135 MB of CSV and 9 MB of statuses, makes
 * 59,000 sites and 118,000 readings. They weigh 0.94 GB as the contract counts it
 * and take 0.48 GB in fact. A container of 8 GB has room for 1.75 GB, one of 6 GB
 * for 1.3 GB, and below 5 GB there is too little for that one.
 */
export function withinHeap(limits: InvocationLimits, large: boolean): InvocationLimits {
  return {
    ...limits,
    outputBytes: Math.min(limits.outputBytes, heapShare(large ? 2.5 : 5, 64)),
    artifactBytes: Math.min(limits.artifactBytes, heapShare(16, 32, 256)),
  };
}

/** The lane of a decode that reads `bytes`: the slot's own, but for a large job of the small one. */
export function laneOf(declared: Lane, bytes: number, layout: LaneLayout): Lane {
  return declared === "small" && isLarge(bytes, layout) ? "large" : declared;
}
