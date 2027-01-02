import { readList } from "../answers.js";
import type { RecordSkipReason } from "../skips.js";
import type { LayoutBlock } from "./block.js";
import { geometryRow } from "./geojson.js";
import { getPath, type LayoutRow } from "./row.js";

/**
 * The rows of a JSON document: the array at `records` (the root by default),
 * each element a record. A point comes from the `point` field, `lon`/`lat`, or
 * a GeoJSON geometry at `geometryPath`. An element that is not an object is
 * no record: it is left out and reported to `onSkip` as malformed. Throws where
 * the body is no JSON or has no such array.
 */
export function decodeJson(
  payload: Buffer,
  block: LayoutBlock,
  onSkip?: (reason: RecordSkipReason) => void,
): LayoutRow[] {
  const rows: LayoutRow[] = [];
  for (const item of readList(payload, "the JSON answer", block.records)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      onSkip?.("malformed");
      continue;
    }
    const fields = item as Record<string, unknown>;
    const geometry = block.geometryPath ? getPath(fields, block.geometryPath) : undefined;
    rows.push(geometryRow(fields, block, geometry));
  }
  return rows;
}
