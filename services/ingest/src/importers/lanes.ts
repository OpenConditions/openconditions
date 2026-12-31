import { totalmem } from "node:os";
import type { Lane } from "@openconditions/importer-contract";

/** How many children a lane keeps, how many of them work at once, and the heap of each. */
export interface LaneSize {
  children: number;
  active: number;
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
  const lane = (name: Lane, children: number, active: number): LaneSize => ({
    children,
    active,
    heapMb: Math.max(LEAST_MB[name], Math.floor((memoryMb * SHARE[name]) / children)),
  });
  return { small: lane("small", 4, 2), large: lane("large", 1, 1), stream: lane("stream", 1, 1) };
}

/**
 * The lane of a decode that reads `bytes`: the slot's own, but the large one
 * for what a small child's heap could not hold.
 */
export function laneOf(declared: Lane, bytes: number, layout: LaneLayout): Lane {
  return declared === "small" && bytes * HEAP_PER_BYTE > layout.small.heapMb * MB
    ? "large"
    : declared;
}
