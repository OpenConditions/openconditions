import { totalmem } from "node:os";
import type { Lane } from "@openconditions/importer-contract";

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

/** The lane of a decode that reads `bytes`: the slot's own, but for a large job of the small one. */
export function laneOf(declared: Lane, bytes: number, layout: LaneLayout): Lane {
  return declared === "small" && isLarge(bytes, layout) ? "large" : declared;
}
