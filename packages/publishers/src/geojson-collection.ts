import type { Feature, FeatureCollection, Geometry } from "geojson";
import { rfc7946Geometry } from "./rfc7946.js";
import type { FeedInfo } from "./types.js";

type Rec = Record<string, unknown>;

export type RecordCollection = FeatureCollection<Geometry | null, Rec> & {
  attribution?: string;
  license?: string;
  url?: string;
  timestamp?: string;
  /** The cursor of the next page; null when this page is the last. */
  next?: string | null;
};

export function recordCollection(
  features: readonly Rec[],
  info: FeedInfo,
  next: string | null | undefined,
  extraProperties?: (record: Rec) => Rec,
): RecordCollection {
  return {
    type: "FeatureCollection",
    ...(info.attribution ? { attribution: info.attribution } : {}),
    ...(info.license ? { license: info.license } : {}),
    ...(info.url ? { url: info.url } : {}),
    ...(info.timestamp ? { timestamp: info.timestamp } : {}),
    ...(next !== undefined ? { next } : {}),
    features: features.map((record): Feature<Geometry | null, Rec> => {
      const { geometry, ...location } = (record["location"] as Rec | undefined) ?? {};
      return {
        type: "Feature",
        id: String(record["id"]),
        geometry: rfc7946Geometry((geometry as Geometry | null | undefined) ?? null),
        properties: { ...record, location, ...extraProperties?.(record) },
      };
    }),
  };
}
