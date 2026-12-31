import {
  type RecordDraft,
  type RecordSkipReason,
  recordSkipped,
} from "@openconditions/ingest-framework/importer";
import { freshness, utcInstant } from "../records.js";

/** A detection stays current for the longest age range a map offers, three days. */
const DETECTION_WINDOW_MS = 72 * 3_600_000;

export const pixelFreshness = (fetchedAt: string, at: Date) =>
  freshness(fetchedAt, utcInstant(new Date(at.getTime() + DETECTION_WINDOW_MS)));

/** Both products trim their cells before interpreting them. */
export function pixelNumber(value: string): number | undefined {
  if (value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function pixelPosition(
  lat: string,
  lon: string,
): [number, number] | "no_geometry" | "malformed" {
  if (lat === "" && lon === "") return "no_geometry";
  const latitude = pixelNumber(lat);
  const longitude = pixelNumber(lon);
  if (
    latitude === undefined ||
    longitude === undefined ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  )
    return "malformed";
  return [longitude, latitude];
}

export function dayNight(pass: string, feedId: string) {
  if (pass === "D") return "day";
  if (pass === "N") return "night";
  if (pass !== "") recordSkipped(feedId, "unknown_value");
  return undefined;
}

/** Keep the first observation of each pixel across all files of a poll. */
export function pixelCollector(feedId: string, observations: RecordDraft[]) {
  const seen = new Set<string>();
  return (draft: RecordDraft | RecordSkipReason) => {
    if (typeof draft === "string") {
      recordSkipped(feedId, draft);
      return;
    }
    const id = String(draft["id"]);
    if (seen.has(id)) return;
    seen.add(id);
    observations.push(draft);
  };
}
