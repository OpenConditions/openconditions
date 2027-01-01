import { bytes, count } from "./amounts.js";

/** The limits of an operator that a poll can go past, in the order they are judged, as a text names them. */
const NAMES = {
  downloadPerDay: "downloads",
  databaseWritesPerDay: "database writes",
  deviceWritesPerDay: "device writes",
  cpuMsPerDay: "CPU time",
  peakMemoryBytes: "peak memory",
  databaseBytes: "database size",
} as const;
export const STOPPING_LIMITS = Object.keys(NAMES) as (keyof typeof NAMES)[];
type StoppingLimit = keyof typeof NAMES;

/** A limit an operator declared, and what does not fit it. */
export interface OverLimit {
  limit: StoppingLimit;
  allowed: number;
  /** What everything together comes to; absent where the limit cannot be checked here. */
  needs?: number | undefined;
  /** What of that the feed takes itself. */
  own?: number | undefined;
}

/** What a declared limit cannot be checked without. */
const UNCHECKED: Partial<Record<StoppingLimit, string>> = {
  downloadPerDay: "the client this feed needs does not say how much it received",
  deviceWritesPerDay: "no device factor is declared",
  cpuMsPerDay: "this process cannot read the CPU counter of its cgroup",
  peakMemoryBytes: "this process cannot read the memory peak of its cgroup",
};

const amount = (limit: StoppingLimit, n: number) =>
  limit === "cpuMsPerDay" ? `${count(n)} ms` : bytes(n);

const unchecked = ({ limit }: OverLimit) =>
  `a limit for ${NAMES[limit]} is declared and cannot be checked: ${UNCHECKED[limit] ?? "it was not measured"}. Remove the limit or provide the measurement`;

/** What a finished trial did not fit, and what its operator can change. */
export function trialOver(over: OverLimit): string {
  const { limit, allowed, needs, own = 0 } = over;
  if (needs === undefined) return unchecked(over);
  const of = (n: number) => amount(limit, n);
  const daily = limit === "databaseBytes" || limit === "peakMemoryBytes" ? "" : " a day";
  // A process that raised its peak keeps it, whatever is paused.
  const remedy =
    limit === "peakMemoryBytes"
      ? "keep fewer outputs or move the feed to the heavy process"
      : limit === "databaseBytes"
        ? "keep fewer outputs or pause another feed"
        : "ask for it less often, keep fewer outputs or pause another feed";
  return (
    `its trial measured ${of(own)} of ${NAMES[limit]}${daily}. With everything else that makes ${of(needs)}, ` +
    `${of(needs - allowed)} more than the limit of ${of(allowed)}. Raise the limit by that much, ${remedy}`
  );
}

/** Why a feed waits although it was measured and fitted: what was really used lately does not fit. */
export function dayOver(over: OverLimit): string {
  const { limit, allowed, needs, own = 0 } = over;
  if (needs === undefined) return unchecked(over);
  const of = (n: number) => amount(limit, n);
  if (limit === "peakMemoryBytes")
    return `a poll of this feed raised the ${NAMES[limit]} to ${of(own)}, and the limit is ${of(allowed)} for ${of(needs)} in all. It waits a day before it tries again. Raise the limit or move the feed to the heavy process`;
  return (
    `the last 24 hours took ${of(needs)} of ${NAMES[limit]}, and the limit is ${of(allowed)}. This feed took ${of(own)} of it and is among ` +
    "the largest that can wait. It goes on once the last 24 hours fit again. Ask for it less often, keep fewer outputs or raise the limit"
  );
}
