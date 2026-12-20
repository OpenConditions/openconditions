import { haversineMeters } from "@openconditions/core";
import type { Issue } from "@openconditions/model";
import { parseStrictNumber } from "./cifs-fields.js";
import { usableGeometry } from "./situation/location.js";

/** Maximum road closure polyline length Waze accepts (20 km). */
const MAX_CLOSURE_METERS = 20_000;

export type PolylineResult =
  | { kind: "empty" }
  | { kind: "invalid" }
  | {
      kind: "ok";
      geometry:
        | { type: "Point"; coordinates: [number, number] }
        | { type: "LineString"; coordinates: [number, number][] };
    };

export function parsePolyline(raw: string | undefined): PolylineResult {
  if (raw === undefined) return { kind: "empty" };
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { kind: "empty" };
  if (tokens.length < 2 || tokens.length % 2 !== 0) return { kind: "invalid" };

  const coords: [number, number][] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const latTok = tokens[i];
    const lonTok = tokens[i + 1];
    if (latTok === undefined || lonTok === undefined) return { kind: "invalid" };
    const lat = parseStrictNumber(latTok);
    const lon = parseStrictNumber(lonTok);
    if (lat === undefined || lon === undefined) return { kind: "invalid" };
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return { kind: "invalid" };
    const prev = coords.at(-1);
    if (prev !== undefined && prev[0] === lon && prev[1] === lat) continue;
    coords.push([lon, lat]);
  }
  const first = coords[0];
  if (first === undefined) return { kind: "invalid" };
  const candidate =
    coords.length === 1
      ? ({ type: "Point", coordinates: first } as const)
      : ({ type: "LineString", coordinates: coords } as const);
  const valid = usableGeometry(candidate);
  if (!valid || (valid.type !== "Point" && valid.type !== "LineString")) {
    return { kind: "invalid" };
  }
  return { kind: "ok", geometry: candidate };
}

export function closureLineIssue(coords: readonly [number, number][]): Issue | undefined {
  const first = coords[0];
  const last = coords.at(-1);
  if (coords.length < 2 || first === undefined || last === undefined) {
    return {
      code: "invalid_value",
      sourcePath: "polyline",
      sourceText: "closure polyline has fewer than two vertices",
    };
  }
  if (coords.length >= 3 && first[0] === last[0] && first[1] === last[1]) {
    return {
      code: "invalid_value",
      sourcePath: "polyline",
      sourceText: "circular closure polyline",
    };
  }
  let lengthMeters = 0;
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const curr = coords[i];
    if (prev !== undefined && curr !== undefined) {
      lengthMeters += haversineMeters(prev, curr);
    }
  }
  if (!(lengthMeters > 0) || lengthMeters > MAX_CLOSURE_METERS) {
    return {
      code: "invalid_value",
      sourcePath: "polyline",
      sourceText:
        lengthMeters > MAX_CLOSURE_METERS
          ? "closure polyline exceeds 20 km"
          : "closure polyline has zero length",
    };
  }
  return undefined;
}
