import type { Effect } from "@openconditions/model";

/** Where a Digitraffic announcement states the restrictions of its first work phase. */
export const PHASE_RESTRICTIONS_PATH = "announcements[0].roadWorkPhases[0].restrictions";

/** Only speeds whose source order was corroborated at ingest can be placed by a root binding. */
export function isDirectionalDigitrafficSpeed(record: Record<string, unknown>): boolean {
  const provenance = record["provenance"] as Record<string, unknown>;
  const location = record["location"] as Record<string, unknown>;
  const direction = location?.["direction"] as Record<string, unknown> | undefined;
  if (
    provenance?.["origin"] !== "feed" ||
    provenance["sourceId"] !== "fi-digitraffic-events" ||
    provenance["sourceFormat"] !== "digitraffic" ||
    record["kind"] !== "roadworks" ||
    typeof location?.["openlr"] !== "string" ||
    !location["openlr"] ||
    direction?.["basis"] !== "geometry" ||
    direction["value"] !== "positive"
  )
    return false;
  return (
    Array.isArray(record["effects"]) &&
    (record["effects"] as Effect[]).some(
      (e) =>
        e.kind === "speed_limit" &&
        e.normalization === "partial" &&
        e.source?.path === PHASE_RESTRICTIONS_PATH &&
        (e.source.tokens?.["direction"] === "pos" || e.source.tokens?.["direction"] === "neg"),
    )
  );
}
