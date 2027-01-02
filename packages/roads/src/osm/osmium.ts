import type { AuxiliaryReader } from "@openconditions/ingest-framework/importer";
import type { OsmWay } from "@openconditions/road-network";
import { parseMaxspeedKph } from "./maxspeed.js";
import { parseOnewayTag } from "./oneway.js";

const NEWLINE = 0x0a;

interface GeojsonFeature {
  type?: string;
  id?: string;
  geometry?: { type?: string; coordinates?: unknown };
  properties?: Record<string, unknown>;
}

/** One line of the sequence as a road; undefined for a malformed line and for any other feature. */
function wayOf(row: string): OsmWay | undefined {
  // RFC 8142 starts each text with a record separator (0x1E).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the separator this strips is a control character by specification
  const line = row.replace(/^\x1e/, "").trim();
  if (line === "") return undefined;
  let feature: GeojsonFeature | null;
  try {
    feature = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (feature?.type !== "Feature") return undefined;

  // osmium's type_id: "w<id>" for a way, "n<id>" and "r<id>" for the rest.
  const { id, geometry } = feature;
  if (typeof id !== "string" || !/^w-?\d+$/.test(id)) return undefined;
  const wayId = Number(id.slice(1));
  if (!Number.isSafeInteger(wayId)) return undefined;
  if (geometry?.type !== "LineString" || !Array.isArray(geometry.coordinates)) return undefined;
  const coords: [number, number][] = [];
  for (const pt of geometry.coordinates) {
    if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      coords.push([pt[0] as number, pt[1] as number]);
    }
  }
  if (coords.length < 2) return undefined;

  const text = (name: string) => {
    const value = feature?.properties?.[name];
    return typeof value === "string" ? value : undefined;
  };
  const ref = text("ref");
  const name = text("name");
  const maxspeedKph = parseMaxspeedKph(text("maxspeed") ?? "");
  return {
    wayId,
    coords,
    highway: text("highway") ?? "",
    ...parseOnewayTag(text("oneway")),
    ...(ref !== undefined ? { ref } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(maxspeedKph !== null ? { maxspeedKph } : {}),
  };
}

/**
 * Reads the output of osmium's `export -f geojsonseq --add-unique-id=type_id`,
 * a GeoJSON Feature per line, into its ways. A line is never split across two
 * reads of it: the rest of a chunk waits for the next.
 */
export function osmiumWays(): AuxiliaryReader {
  let rest: Buffer[] = [];
  return {
    write(chunk) {
      const ways: OsmWay[] = [];
      let from = 0;
      for (let at = chunk.indexOf(NEWLINE); at >= 0; at = chunk.indexOf(NEWLINE, from)) {
        const way = wayOf(Buffer.concat([...rest, chunk.subarray(from, at)]).toString("utf8"));
        if (way !== undefined) ways.push(way);
        rest = [];
        from = at + 1;
      }
      if (from < chunk.length) rest.push(Buffer.from(chunk.subarray(from)));
      return ways;
    },
    close() {
      const way = wayOf(Buffer.concat(rest).toString("utf8"));
      return way === undefined ? [] : [way];
    },
  };
}
