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

/** The size of each lane. Two that name the very same one share its children. */
export type LaneLayout = Readonly<Record<Lane, LaneSize>>;

const MB = 1024 * 1024;

/** Each lane's share of the memory all readers may take together. */
const SHARE = { large: 0.6, stream: 0.24, small: 0.16 };

/** The least heap a lane's child is given: with less its readers fail on what they are there for. */
const LEAST_MB = { large: 512, stream: 256, small: 96 };

/** How many small children there are at most, and at least: one for a read and one for polls. */
const SMALL_CHILDREN = { most: 4, least: 2 };

/** The least all readers can do with: two small ones, and one that serves large work and streams in turn. */
const LEAST_BUDGET_MB = SMALL_CHILDREN.least * LEAST_MB.small + LEAST_MB.large;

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
 * limit, else of the machine's memory. Throws on a setting that is no number of MB.
 */
export function importerMemoryMb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_IMPORTER_MEMORY_MB"];
  if (raw !== undefined && raw !== "") {
    const mb = Number(raw);
    if (Number.isSafeInteger(mb) && mb > 0) return mb;
    throw new Error("OPENCONDITIONS_IMPORTER_MEMORY_MB must be a whole number of MB");
  }
  const limit = process.constrainedMemory();
  const total = totalmem();
  return Math.floor(((limit > 0 && limit < total ? limit : total) / MB) * DEFAULT_PART);
}

/**
 * Splits the readers' memory over the lanes so that the heaps of every child
 * there may be at once, idle ones and trials included, fit it together. With
 * less memory there are fewer small children, then large work and streams share one
 * child. Throws, saying what to change, where not even that fits.
 */
export function laneLayout(memoryMb = importerMemoryMb()): LaneLayout {
  if (memoryMb < LEAST_BUDGET_MB) {
    throw new Error(
      `importers have ${memoryMb} MB of memory and need at least ${LEAST_BUDGET_MB}: ` +
        `set OPENCONDITIONS_IMPORTER_MEMORY_MB to ${LEAST_BUDGET_MB} or more, or give the container ` +
        `at least ${Math.ceil(LEAST_BUDGET_MB / DEFAULT_PART)} MB`,
    );
  }
  for (const apart of [true, false]) {
    const big = LEAST_MB.large + (apart ? LEAST_MB.stream : 0);
    const children = Math.min(SMALL_CHILDREN.most, Math.floor((memoryMb - big) / LEAST_MB.small));
    if (children >= SMALL_CHILDREN.least) return split(memoryMb, children, apart);
  }
  throw new Error("unreachable: the least budget holds the least layout");
}

/** The layout of so many small children whose heaps come to no more than the memory there is. */
function split(memoryMb: number, children: number, apart: boolean): LaneLayout {
  const smallMb = Math.max(LEAST_MB.small, Math.floor((memoryMb * SHARE.small) / children));
  const rest = memoryMb - children * smallMb;
  const streamMb = apart
    ? Math.max(LEAST_MB.stream, Math.floor((rest * SHARE.stream) / (SHARE.stream + SHARE.large)))
    : 0;
  const one = (heapMb: number): LaneSize => ({ children: 1, active: 1, reserved: 0, heapMb });
  const large = one(rest - streamMb);
  return {
    // One place is kept for reads; with few children a poll still has one beside it.
    small: {
      children,
      active: Math.max(SMALL_CHILDREN.least, children - 1),
      reserved: 1,
      heapMb: smallMb,
    },
    large,
    stream: apart ? one(streamMb) : large,
  };
}

/** What the heaps of every child a layout allows come to together. */
export const layoutMb = (layout: LaneLayout): number =>
  [...new Set(Object.values(layout))].reduce(
    (sum, { children, heapMb }) => sum + children * heapMb,
    0,
  );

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
