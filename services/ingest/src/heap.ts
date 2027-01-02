import { getHeapStatistics } from "node:v8";

const MB = 1024 * 1024;

/**
 * The heap this process really has, which its container's memory decides. What
 * others can make the service hold at once is a share of it, so a smaller machine
 * refuses sooner instead of running out.
 */
export const heapBytes = (): number => getHeapStatistics().heap_size_limit;

/** One `part`-th of the heap, never less than `leastMb` and, where given, never more than `mostMb`. */
export const heapShare = (part: number, leastMb: number, mostMb = Number.POSITIVE_INFINITY) =>
  Math.floor(Math.min(mostMb * MB, Math.max(leastMb * MB, heapBytes() / part)));
