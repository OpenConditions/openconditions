import type { Contributor } from "@openconditions/core";
import { RoutingExportLimit } from "@openconditions/publishers";

/** Weekly buckets on the same stretch with identical rights and contributors. */
export type SegmentProfileGroup = {
  fromFraction: number;
  toFraction: number;
  geometry: [number, number][] | null;
  segmentId: string;
  wayId: string | number;
  dir: string;
  freeFlowKph: number | null;
  hours: Record<string, number>;
  nativeSources: string[];
  contributors: Contributor[];
  lineageComplete: boolean;
  permissionLicenses: string[] | null;
};

/** First/last local hour (inclusive) of Valhalla's `constrained` window --
 * `constrained` applies strictly 07:00-19:00 local, `freeflow` at night. */
const DAYTIME_START_HOUR = 7;
const DAYTIME_END_HOUR = 19;

/** Median of a non-empty numeric array (average of the two middle values on
 * an even-length input). Caller guarantees non-empty. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid];
  if (upper === undefined) return Number.NaN;
  if (sorted.length % 2 === 0) {
    const lower = sorted[mid - 1];
    return lower === undefined ? upper : (lower + upper) / 2;
  }
  return upper;
}

// OpenMapX bounds both the text and what the predicted-traffic reader parses.
const MAX_PROFILES = 65_536;
const PROFILES_JSON_MAX_BYTES = 64 * 1024 * 1024;

/** The query orders parts of a stretch together, with its geometry on the first part. */
export class RoutingProfiles {
  private readonly rows: string[] = [];
  private readonly names = new Set<string>();
  private containers = 1; // outer array
  private members = 0;
  private values = 0;
  private stretch?: {
    key: string;
    first: SegmentProfileGroup;
    hourly: (number | null)[];
    sources: Set<string>;
    credits: Map<string, Contributor>;
    complete: boolean;
  };

  constructor(
    private readonly osm: Contributor[],
    private bytesLeft = PROFILES_JSON_MAX_BYTES,
  ) {
    this.charge(2); // []
  }

  private charge(bytes: number) {
    this.bytesLeft -= bytes;
    if (this.bytesLeft < 0)
      throw new RoutingExportLimit("profiles JSON exceeds the router byte limit");
  }

  private count(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    this.containers++;
    if (Array.isArray(value)) {
      this.values += value.length;
      for (const item of value) this.count(item);
    } else {
      for (const [key, item] of Object.entries(value)) {
        this.members++;
        this.names.add(key);
        this.count(item);
      }
    }
    if (
      this.containers > 1_000_000 ||
      this.members > 40 * MAX_PROFILES ||
      this.names.size > 4096 ||
      this.values > MAX_PROFILES * (1 + 168)
    )
      throw new RoutingExportLimit("profiles JSON exceeds the router structure limits");
  }

  add(row: SegmentProfileGroup): void {
    const key = `${row.segmentId}:${row.fromFraction}:${row.toFraction}`;
    if (this.stretch?.key !== key) {
      this.flush();
      if (this.rows.length >= MAX_PROFILES)
        throw new RoutingExportLimit("profiles JSON exceeds the router row limit");
      if (
        (row.fromFraction !== 0 || row.toFraction !== 1) &&
        (!row.geometry || row.geometry.length < 2 || row.geometry.length > 2048)
      )
        throw new RoutingExportLimit("profile path is outside the router geometry limits");
      this.stretch = {
        key,
        first: row,
        hourly: new Array<number | null>(168).fill(null),
        sources: new Set(),
        credits: new Map(),
        complete: true,
      };
    }
    const stretch = this.stretch;
    for (const [hour, speed] of Object.entries(row.hours)) stretch.hourly[Number(hour)] = speed;
    for (const source of row.nativeSources) stretch.sources.add(source);
    for (const credit of row.contributors) stretch.credits.set(JSON.stringify(credit), credit);
    stretch.complete &&= row.lineageComplete;
  }

  private flush(): void {
    if (!this.stretch) return;
    const { first, hourly, sources, credits, complete } = this.stretch;
    const { wayId, dir, geometry, fromFraction, toFraction, freeFlowKph } = first;
    const daytime = hourly.filter(
      (v, i): v is number =>
        v != null && i % 24 >= DAYTIME_START_HOUR && i % 24 <= DAYTIME_END_HOUR,
    );
    for (const credit of this.osm) credits.set(JSON.stringify(credit), credit);
    const profile = {
      way_id: String(wayId),
      dir,
      ...(geometry ? { from_fraction: fromFraction, to_fraction: toFraction, geometry } : {}),
      free_flow_kph: freeFlowKph,
      constrained_kph: daytime.length > 0 ? median(daytime) : freeFlowKph,
      hourly,
      lineage_version: 1,
      native_sources: [...sources].sort(),
      contributors: [...credits.values()],
      lineage_complete: complete,
    };
    this.values++; // one element of the outer array
    this.count(profile);
    const json = JSON.stringify(profile);
    this.charge(Buffer.byteLength(json) + (this.rows.length ? 1 : 0));
    this.rows.push(json);
    this.stretch = undefined;
  }

  finish(): string {
    this.flush();
    return `[${this.rows.join(",")}]`;
  }
}
