const OSM_DAY_NAMES = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

/** Days as OSM writes them: runs as `Mo-Fr`, single days and pairs listed. */
export function osmDays(indices: readonly number[]): string {
  const runs: [number, number][] = [];
  for (const i of [...indices].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last !== undefined && last[1] === i - 1) last[1] = i;
    else runs.push([i, i]);
  }
  return runs
    .map(([a, b]) =>
      a === b
        ? OSM_DAY_NAMES[a]
        : `${OSM_DAY_NAMES[a]}${b === a + 1 ? "," : "-"}${OSM_DAY_NAMES[b]}`,
    )
    .join(",");
}
