import { recordSkipped } from "@openconditions/ingest-framework/importer";
import { featuresToRoadEvents } from "./geojson.js";
import type { RoadEvent } from "./model.js";
import { recordsOf } from "./reader-fields.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Generic reader for flat JSON arrays of point records (e.g. Thailand iTIC).
 * It wraps each record as a pseudo-feature and reuses the GeoJSON
 * reader's field mapping — geometry is built from the mapping's lonField/latField
 * (so there is no parsing logic duplicated here). The records array is the JSON
 * root, or `mapping.arrayPath` when nested (e.g. LTA-style `{value:[…]}`).
 */

export function parseFlatJson(
  input: string | Buffer | unknown,
  src: SourceDescriptor,
): RoadEvent[] {
  const rows = recordsOf(input, "the JSON answer", src.geojson?.arrayPath);
  // A row that is no object has no fields to map.
  const records = rows.filter(
    (row): row is Record<string, unknown> =>
      row !== null && typeof row === "object" && !Array.isArray(row),
  );
  recordSkipped(src.id, "malformed", rows.length - records.length);
  // Wrap each record as a pseudo-feature (no geometry); the reader builds the
  // point from the mapping's lonField/latField.
  const features = records.map((properties) => ({
    type: "Feature" as const,
    geometry: null,
    properties,
  }));
  return featuresToRoadEvents(features, undefined, src, "flatjson");
}
