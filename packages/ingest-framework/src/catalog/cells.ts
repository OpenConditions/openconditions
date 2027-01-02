import type { SlotDescriptor } from "@openconditions/importer-contract";

/** An area in degrees: west, south, east, north. */
type BBox = readonly [number, number, number, number];

/**
 * One cell of the fixed grid an on-demand feed is read on, as far as it lies in
 * the feed's coverage: nothing beyond that is asked for.
 */
export interface Cell {
  /** `<cellDeg>/<ix>/<iy>`: stable across reads, so a cell is cached and fetched once. */
  id: string;
  west: number;
  south: number;
  east: number;
  north: number;
}

const EARTH_RADIUS_KM = 6371;

/** The names a request text may use for the cell it is filled for: `{west}`, no `$`. */
export const CELL_PLACEHOLDER_NAMES = [
  "west",
  "south",
  "east",
  "north",
  "lat",
  "lon",
  "radiusKm",
] as const;

export type CellPlaceholderName = (typeof CELL_PLACEHOLDER_NAMES)[number];

/** Whether a request text names a cell placeholder. `${west}` is a credential, not one. */
export function usesCellPlaceholder(text: string | undefined): boolean {
  return (
    text !== undefined &&
    new RegExp(`(?<!\\$)\\{(${CELL_PLACEHOLDER_NAMES.join("|")})\\}`).test(text)
  );
}

/** Drops the float noise of `ix * cellDeg` (3 * 0.1 is 0.30000000000000004). */
function edge(index: number, cellDeg: number): number {
  return Number((index * cellDeg).toFixed(9));
}

/** A coordinate in grid units, rounded so an edge on a grid line is exactly an integer
 *  (0.3 / 0.1 is 2.9999999999999996). */
function gridUnits(degrees: number, cellDeg: number): number {
  const units = degrees / cellDeg;
  const nearest = Math.round(units);
  // Very fine grids can lose more than a billionth of a cell in a single division.
  if (Math.abs(units - nearest) <= Number.EPSILON * Math.abs(units)) return nearest;
  return Number(units.toFixed(9));
}

/** The first and the last cell on one axis that an interval within another one takes. */
function cellRange([from, to]: [number, number], [least, most]: [number, number], cellDeg: number) {
  // What ends on a grid line takes no cell beyond it, so a point on the far edge takes the last one.
  const last = (edge: number, first: number) =>
    Math.max(first, Math.ceil(gridUnits(edge, cellDeg)) - 1);
  const first = Math.floor(gridUnits(Math.max(from, least), cellDeg));
  const end = last(most, Math.floor(gridUnits(least, cellDeg)));
  const start = Math.min(first, end);
  return [start, Math.min(last(Math.min(to, most), start), end)] as const;
}

/** The grid indices, first and last on each axis, of the cells covering a bbox within another. */
function gridRange(bbox: BBox, cellDeg: number, within: BBox) {
  // Edges are published to nine decimal places. Finer cells can collapse to zero width.
  if (!Number.isFinite(cellDeg) || cellDeg < 1e-9) throw new RangeError("invalid cell precision");
  const [west, south, east, north] = bbox;
  const [ix0, ix1] = cellRange([west, east], [within[0], within[2]], cellDeg);
  const [iy0, iy1] = cellRange([south, north], [within[1], within[3]], cellDeg);
  if (![ix0, iy0, ix1, iy1, ix1 + 1, iy1 + 1].every(Number.isSafeInteger)) {
    throw new RangeError("unsafe cell index");
  }
  return { ix0, iy0, ix1, iy1 };
}

/**
 * How many cells `cellsCovering` returns for a bbox, computed from the grid
 * indices alone: a caller can refuse a wide area before building its cells.
 */
export function cellCount(bbox: BBox, cellDeg: number, within: BBox): number {
  const { ix0, iy0, ix1, iy1 } = gridRange(bbox, cellDeg, within);
  return (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
}

/**
 * The grid cells that cover a bbox (`[west, south, east, north]`), row by row
 * from the south, west to east, each cut to what lies `within` a feed's
 * coverage. A bbox edge on a grid line takes no cell beyond it. The grid is
 * anchored at 0°, 0°, so the same place is always the same cell.
 */
export function cellsCovering(bbox: BBox, cellDeg: number, within: BBox): Cell[] {
  const { ix0, iy0, ix1, iy1 } = gridRange(bbox, cellDeg, within);
  const cells: Cell[] = [];
  for (let iy = iy0; iy <= iy1; iy++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      cells.push({
        id: `${cellDeg}/${ix}/${iy}`,
        west: Math.max(edge(ix, cellDeg), within[0]),
        south: Math.max(edge(iy, cellDeg), within[1]),
        east: Math.min(edge(ix + 1, cellDeg), within[2]),
        north: Math.min(edge(iy + 1, cellDeg), within[3]),
      });
    }
  }
  return cells;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** The centre of a cell. */
export function cellCentre(cell: Cell): { lat: number; lon: number } {
  return { lat: (cell.south + cell.north) / 2, lon: (cell.west + cell.east) / 2 };
}

/** The value each placeholder takes for a cell. */
export function cellValues(cell: Cell): Record<CellPlaceholderName, string> {
  const { lat, lon } = cellCentre(cell);
  return {
    west: String(cell.west),
    south: String(cell.south),
    east: String(cell.east),
    north: String(cell.north),
    lat: String(Number(lat.toFixed(9))),
    lon: String(Number(lon.toFixed(9))),
    radiusKm: String(cellRadiusKm(cell)),
  };
}

/** The distance from a cell's centre to its farthest corner, rounded up to 0.1 km. */
export function cellRadiusKm(cell: Cell): number {
  const { lat, lon } = cellCentre(cell);
  const km = Math.max(
    haversineKm(lat, lon, cell.south, cell.west),
    haversineKm(lat, lon, cell.south, cell.east),
    haversineKm(lat, lon, cell.north, cell.west),
    haversineKm(lat, lon, cell.north, cell.east),
  );
  // Subtracting the noise floor keeps an exact tenth from rounding up a step.
  return Math.ceil(km * 10 - 1e-9) / 10;
}

/** Every position of a GeoJSON geometry; undefined where it has none, or one that is no place. */
function positionsOf(geometry: unknown): [number, number][] | undefined {
  const { coordinates, geometries } = (geometry ?? {}) as Record<string, unknown>;
  const out: [number, number][] = [];
  const walk = (value: unknown): boolean => {
    if (!Array.isArray(value) || value.length === 0) return false;
    if (Array.isArray(value[0])) return value.every(walk);
    const [lon, lat] = value as unknown[];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
    out.push([lon as number, lat as number]);
    return true;
  };
  if (Array.isArray(geometries)) {
    const parts = geometries.map(positionsOf);
    return parts.length > 0 && parts.every((part) => part !== undefined) ? parts.flat() : undefined;
  }
  return walk(coordinates) ? out : undefined;
}

/** The value of an interval nearest to `at`, the short way round the globe for a longitude. */
function nearest(at: number, from: number, to: number, round?: 360): number {
  if (at >= from && at <= to) return at;
  const away = (edge: number) => {
    const gap = Math.abs(at - edge);
    return round === undefined ? gap : Math.min(gap, round - gap);
  };
  return away(from) <= away(to) ? from : to;
}

/** A publisher's earth may be another sphere than ours, and its distances rounded. */
const ROUNDING = { share: 0.01, km: 0.1 } as const;

/**
 * Whether what a cell was answered with lies where its request can have asked
 * for it: in the cell, or beyond it as far as its format reaches
 * ({@link SlotDescriptor.cellReach}). An object of several positions does where
 * the cell meets the box around them, or one of them does.
 */
export function liesAt(
  geometry: unknown,
  cell: Cell,
  reach: SlotDescriptor["cellReach"] = 0,
): boolean {
  const positions = positionsOf(geometry);
  if (positions === undefined) return false;
  const { lat, lon } = cellCentre(cell);
  const [lons, lats] = [positions.map(([x]) => x), positions.map(([, y]) => y)];
  const met =
    Math.min(...lons) <= cell.east &&
    Math.max(...lons) >= cell.west &&
    Math.min(...lats) <= cell.north &&
    Math.max(...lats) >= cell.south;
  const limit = reach === "circle" ? cellRadiusKm(cell) : reach;
  const most = limit === 0 ? 0 : limit * (1 + ROUNDING.share) + ROUNDING.km;
  return (
    met ||
    positions.some(([x, y]) => {
      const km =
        reach === "circle"
          ? haversineKm(lat, lon, y, x)
          : haversineKm(
              y,
              x,
              nearest(y, cell.south, cell.north),
              nearest(x, cell.west, cell.east, 360),
            );
      return km <= most;
    })
  );
}
