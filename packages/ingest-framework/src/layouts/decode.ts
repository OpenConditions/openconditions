import type { RecordSkipReason } from "../skips.js";
import type { LayoutBlock } from "./block.js";
import { decodeCsv } from "./csv.js";
import { decodeGeoJson } from "./geojson.js";
import { decodeJson } from "./json.js";
import type { LayoutRow } from "./row.js";

/**
 * Decode a payload into rows. A row with no placeable point carries none but
 * says why; the domain decides whether to skip it. An item that is no record
 * at all is left out and reported to `onSkip` with the reason. Throws on a
 * payload without the list or the columns the block reads.
 */
export function decodeLayout(
  kind: "geojson" | "json" | "csv",
  payload: Buffer,
  block: LayoutBlock,
  onSkip?: (reason: RecordSkipReason) => void,
): LayoutRow[] {
  if (kind === "csv") return decodeCsv(payload, block);
  return kind === "geojson" ? decodeGeoJson(payload, block) : decodeJson(payload, block, onSkip);
}
