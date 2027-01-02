import type { Registry } from "@openconditions/model";
import type { RowBytes, SeriesCount } from "./measured.js";

/**
 * What the history of a selection takes once it reaches as far back as it is kept, and
 * how much of that is still to come. Only a preview and a trial look ahead like this. A
 * poll goes by the room that is left.
 */

const DAY_SEC = 86_400;

/** What a row of history is taken to need while the database has no statistics of its table. */
const PLANNED_ROW_BYTES = 1024;

/** Samples, which leave with the partition of their day, and hourly summaries, which are deleted row by row. */
export interface History {
  sample: number;
  hour: number;
}

/** How long history is kept, by the registry and by the days set for the summaries. */
export interface HistoryKept {
  registry: Registry;
  hourlyDays: number;
}

/** Whether readings of a property are kept as samples, for how many days, and summed up by the hour. */
export function historyOf(
  registry: Registry,
  { property, component }: Pick<SeriesCount, "property" | "component">,
) {
  const retention = registry.property(property)?.retention;
  if (retention?.latestOnly || (component && retention?.componentHistory === false))
    return undefined;
  const hourly = retention?.rollup?.period === "hourly";
  return { days: retention?.rawDays, hourly };
}

/** The rows these series come to, read every `cadenceSec`; undefined where some are kept for good. */
export function historyRows(
  series: readonly SeriesCount[],
  cadenceSec: number,
  { registry, hourlyDays }: HistoryKept,
): History | undefined {
  const rows = { sample: 0, hour: 0 };
  for (const counted of series) {
    const history = historyOf(registry, counted);
    if (history === undefined) continue;
    if (history.days === undefined) return undefined;
    // Days leave together at UTC midnight plus one hour of drop slack.
    rows.sample += counted.series * Math.ceil((history.days * DAY_SEC + 25 * 3600) / cadenceSec);
    if (history.hourly) rows.hour += counted.series * 24 * hourlyDays;
  }
  return rows;
}

export const historyBytes = (rows: History, width: RowBytes): History => ({
  sample: rows.sample * (width.sample ?? PLANNED_ROW_BYTES),
  hour: rows.hour * (width.hour ?? PLANNED_ROW_BYTES),
});

/**
 * What the tables have yet to grow by until they hold all of `histories`. Feeds share
 * them, so this is only known of all feeds together. What a table takes already is room
 * these rows have: PostgreSQL uses the room of deleted rows again and does not give it
 * back, and the history of a feed that was deselected leaves over the same days as that
 * of the next one builds up. Neither table has the other's room.
 */
export function historyToCome(histories: readonly History[], stored: History): number {
  const grows = (kind: keyof History) =>
    Math.max(0, histories.reduce((sum, history) => sum + history[kind], 0) - stored[kind]);
  return Math.ceil(grows("sample") + grows("hour"));
}
