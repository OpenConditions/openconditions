import { haversineMeters } from "@openconditions/core";
import type { DirectionRef, Effect, Geometry } from "@openconditions/model";
import type { ProjectionDiagnostics } from "./export-diagnostics.js";
import { fmtCoord } from "./situation-cifs-types.js";

/** Maximum road closure polyline length Waze accepts (20 km). */
const MAX_CLOSURE_METERS = 20_000;

export interface SerializedGeometry {
  polyline: string;
  direction: "ONE_DIRECTION" | "BOTH_DIRECTIONS";
}

export function serializeGeometryAndDirection(
  geometry: Geometry | null | undefined,
  direction: DirectionRef | undefined,
  isClosure: boolean,
  diagnostics: ProjectionDiagnostics,
  locationPath: string,
  directionPath: string,
  effect?: Effect,
  emitDiagnostics = true,
): SerializedGeometry | undefined {
  const report = (
    code: Parameters<ProjectionDiagnostics["emit"]>[0],
    path: string,
    message: string,
  ) => {
    if (emitDiagnostics) diagnostics.emit(code, "message", "withheld", path, message, effect);
  };

  if (!geometry) {
    report(
      "missing_geometry",
      `${locationPath}/geometry`,
      "This CIFS message is withheld: no usable geometry is available.",
    );
    return undefined;
  }

  if (geometry.type === "LineString") {
    let dir: "ONE_DIRECTION" | "BOTH_DIRECTIONS";
    let reverse = false;
    if (direction === undefined || direction.value === "both") {
      dir = "BOTH_DIRECTIONS";
    } else if (direction.basis === "geometry" && direction.value === "positive") {
      dir = "ONE_DIRECTION";
    } else if (direction.basis === "geometry" && direction.value === "negative") {
      dir = "ONE_DIRECTION";
      reverse = true;
    } else {
      report(
        "unrepresentable_direction",
        directionPath,
        "This CIFS message is withheld: CIFS cannot infer travel order from this direction.",
      );
      return undefined;
    }

    const rawCoords = reverse ? [...geometry.coordinates].reverse() : geometry.coordinates;
    const serialized: Array<{ latStr: string; lonStr: string; lat: number; lon: number }> = [];
    for (const pos of rawCoords) {
      const lon = pos[0];
      const lat = pos[1];
      if (typeof lon !== "number" || typeof lat !== "number") continue;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      const latStr = fmtCoord(lat);
      const lonStr = fmtCoord(lon);
      const prev = serialized.at(-1);
      if (prev !== undefined && prev.latStr === latStr && prev.lonStr === lonStr) continue;
      serialized.push({ latStr, lonStr, lat: Number(latStr), lon: Number(lonStr) });
    }

    if (serialized.length < 2) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS message is withheld: line collapses to fewer than two distinct vertices at 6-decimal precision.",
      );
      return undefined;
    }

    // Reject circular polylines (first serialized vertex === last serialized vertex for ≥ 3 vertices).
    const first = serialized[0];
    const last = serialized.at(-1);
    if (
      serialized.length >= 3 &&
      first !== undefined &&
      last !== undefined &&
      first.latStr === last.latStr &&
      first.lonStr === last.lonStr
    ) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS message is withheld: circular polylines are not accepted by CIFS.",
      );
      return undefined;
    }

    let lengthMeters = 0;
    for (let i = 1; i < serialized.length; i++) {
      const a = serialized[i - 1];
      const b = serialized[i];
      if (a !== undefined && b !== undefined) {
        lengthMeters += haversineMeters([a.lon, a.lat], [b.lon, b.lat]);
      }
    }
    if (!(lengthMeters > 0)) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS message is withheld: serialized line has zero length.",
      );
      return undefined;
    }
    if (isClosure && lengthMeters > MAX_CLOSURE_METERS) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS closure is withheld: polyline exceeds CIFS 20 km closure length limit.",
      );
      return undefined;
    }

    return {
      polyline: serialized.map((p) => `${p.latStr} ${p.lonStr}`).join(" "),
      direction: dir,
    };
  }

  if (geometry.type === "Point") {
    if (isClosure) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS ROAD_CLOSED message is withheld: road closures require a LineString.",
      );
      return undefined;
    }
    // Single-point alerts are exported only with explicit bilateral evidence so
    // unstated or one-way points are never widened to BOTH_DIRECTIONS.
    if (direction?.value !== "both") {
      report(
        direction !== undefined ? "unrepresentable_direction" : "missing_geometry",
        direction !== undefined ? directionPath : `${locationPath}/geometry`,
        "This single-point CIFS alert is withheld: single-point alerts require explicit bilateral direction.",
      );
      return undefined;
    }
    const [lon, lat] = geometry.coordinates;
    if (
      typeof lon !== "number" ||
      typeof lat !== "number" ||
      !Number.isFinite(lon) ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      lon < -180 ||
      lon > 180
    ) {
      report(
        "missing_geometry",
        `${locationPath}/geometry`,
        "This CIFS message is withheld: point coordinates are out of range.",
      );
      return undefined;
    }
    return {
      polyline: `${fmtCoord(lat)} ${fmtCoord(lon)}`,
      direction: "BOTH_DIRECTIONS",
    };
  }

  report(
    "missing_geometry",
    `${locationPath}/geometry`,
    `This CIFS message is withheld: ${geometry.type} geometry cannot be represented as a CIFS polyline.`,
  );
  return undefined;
}
