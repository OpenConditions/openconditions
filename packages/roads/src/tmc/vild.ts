/** VILD is not Dutch RDS-TMC/LCL. Its release/version/subversion wire identity
 * is matched literally; no fabricated TABCD or cross-edition road fallback. */
import type { PointGeometry } from "@openconditions/core";
import type { RoadEvent } from "../model.js";
import type { AlertCReference, TmcUnresolvedReason } from "./resolve.js";
import vild613a from "./snapshots/vild-nl-6.13.A.json" with { type: "json" };
import vild614a from "./snapshots/vild-nl-6.14.A.json" with { type: "json" };

export type VildReference = AlertCReference & {
  type?: string;
  hasOffsets?: boolean;
  hasSecondary?: boolean;
};
export type VildResolution =
  | { ok: true; geometry: PointGeometry; locationTable: NonNullable<RoadEvent["locationTable"]> }
  | { ok: false; reason: TmcUnresolvedReason | "unsupported-reference" };

/** NDW publishes references to both editions at the same time. */
const SNAPSHOTS = [vild613a, vild614a];

/** Each edition's points by code, built on first use and never merged: a code
 * can move, appear or disappear between editions. */
const pointsByEdition = new Map<string, Map<number, [number, number]>>();

function pointsOf(snapshot: (typeof SNAPSHOTS)[number]): Map<number, [number, number]> {
  let points = pointsByEdition.get(snapshot.edition);
  if (!points) {
    points = new Map(
      snapshot.points.map(([code, lon, lat]) => [code as number, [lon as number, lat as number]]),
    );
    pointsByEdition.set(snapshot.edition, points);
  }
  return points;
}

/** Only the zero-offset Method2 point form measured in the NDW feed is enabled.
 * A coded point is a coarse location, never a calibrated closure extent. */
export function resolveVild(ref: VildReference): VildResolution {
  const country = ref.country?.trim();
  const table = ref.table?.trim();
  const version = ref.version?.trim();
  const editions = SNAPSHOTS.filter(
    ({ reference }) => reference.country === country && reference.table === table,
  );
  if (editions.length === 0) return { ok: false, reason: "no-table" };
  if (!version) return { ok: false, reason: "version-missing" };
  const snapshot = editions.find(({ reference }) => reference.version === version);
  if (!snapshot) return { ok: false, reason: "version-mismatch" };
  if (
    ref.type !== "AlertCMethod2Point" ||
    ref.hasOffsets ||
    ref.hasSecondary ||
    ref.secondary !== undefined
  )
    return { ok: false, reason: "unsupported-reference" };
  const primary = ref.primary;
  if (typeof primary !== "number" || !Number.isSafeInteger(primary) || primary <= 0)
    return { ok: false, reason: "no-reference" };
  const coordinate = pointsOf(snapshot).get(primary);
  if (!coordinate) return { ok: false, reason: "unknown-code" };
  return {
    ok: true,
    geometry: { type: "Point", coordinates: [...coordinate] },
    locationTable: {
      ref: "VILD",
      version: snapshot.edition,
      attribution: snapshot.attribution,
      license: snapshot.license,
    },
  };
}
