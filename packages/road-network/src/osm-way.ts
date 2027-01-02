/** One OpenStreetMap road: a `highway` way with the tags the segment graph is built from. */
export interface OsmWay {
  wayId: number;
  /** In the order of the way's nodes, which `oneway` and `onewayReversed` are relative to. */
  coords: [number, number][];
  highway: string;
  oneway: boolean;
  /**
   * Set for `oneway=-1`: the way carries traffic against its node order. The
   * segment builder emits `:b` with reversed geometry.
   */
  onewayReversed?: boolean;
  ref?: string;
  name?: string;
  maxspeedKph?: number;
}

/**
 * Which reading of OpenStreetMap's tags {@link OsmWay} holds. A region's
 * import names it, and a graph is only built from ways read this way: raise it
 * whenever the same extract gives other ways.
 */
export const OSM_WAY_VERSION = 1;

const MEMBERS: Readonly<Record<string, (value: unknown) => boolean>> = {
  wayId: (v) => Number.isSafeInteger(v),
  coords: (v) => Array.isArray(v) && v.length >= 2 && v.every(isPosition),
  highway: (v) => typeof v === "string",
  oneway: (v) => typeof v === "boolean",
  onewayReversed: (v) => typeof v === "boolean",
  ref: (v) => typeof v === "string",
  name: (v) => typeof v === "string",
  maxspeedKph: (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
};
const REQUIRED = ["wayId", "coords", "highway", "oneway"];

const isPosition = (v: unknown): boolean =>
  Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]);

/** Whether a value is an {@link OsmWay} and nothing more; a country has too many for a schema. */
export function isOsmWay(value: unknown): value is OsmWay {
  if (typeof value !== "object" || value === null) return false;
  for (const name of REQUIRED) if (!Object.hasOwn(value, name)) return false;
  for (const [name, member] of Object.entries(value)) {
    const check = Object.hasOwn(MEMBERS, name) ? MEMBERS[name] : undefined;
    if (check?.(member) !== true) return false;
  }
  return true;
}
