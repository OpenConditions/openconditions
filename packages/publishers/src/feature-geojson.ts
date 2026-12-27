import {
  type RecordCollection as FeatureRecordCollection,
  recordCollection,
} from "./geojson-collection.js";
import { geoJsonLdContext, recordIri } from "./geojson-ld.js";
import type { FeedInfo } from "./types.js";

type Rec = Record<string, unknown>;

export type { FeatureRecordCollection };

/**
 * Feature records as a GeoJSON FeatureCollection: each record as a GeoJSON
 * feature whose geometry is its location's and whose properties are the
 * record itself (its location without the geometry the GeoJSON feature
 * already carries). Components ride along exactly when the records carry
 * them. Records are never rebuilt, only wrapped; a geometry is only put in
 * the form RFC 7946 asks of a producer (`rfc7946Geometry`).
 */
export function featuresToGeoJSON(
  features: readonly Rec[],
  info: FeedInfo = {},
  opts: { next?: string | null } = {},
): FeatureRecordCollection {
  return recordCollection(features, info, opts.next);
}

/** The schema.org and SOSA terms a feature's fields map to. */
const CONTEXT = geoJsonLdContext({
  kind: "oc:kind",
  subtype: "oc:subtype",
  lifecycle: "oc:lifecycle",
  components: "sosa:hosts",
  name: "schema:name",
  description: "schema:description",
  operator: "schema:provider",
  owner: "schema:owner",
  address: "schema:address",
  openingHours: "schema:openingHours",
  externalIds: "schema:identifier",
  provenance: "oc:provenance",
  recordedAt: "schema:dateModified",
});

export type FeatureRecordJsonLd = FeatureRecordCollection & { "@context": unknown };

/**
 * Feature records as GeoJSON-LD: the GeoJSON collection with a
 * schema.org/SOSA `@context`, each feature identified by its record's IRI.
 * Every feature is a `schema:Place`; a measurement site is also a
 * `sosa:Platform`, whose properties list the channels it hosts. The record id
 * stays in the properties.
 */
export function featuresToJsonLd(
  features: readonly Rec[],
  info: FeedInfo = {},
  opts: { next?: string | null } = {},
): FeatureRecordJsonLd {
  const fc = featuresToGeoJSON(features, info, opts);
  return {
    "@context": CONTEXT,
    ...fc,
    features: fc.features.map((f) => ({
      ...f,
      id: recordIri(f.id),
      "@type":
        f.properties["kind"] === "measurement_site"
          ? ["schema:Place", "sosa:Platform"]
          : "schema:Place",
    })) as FeatureRecordCollection["features"],
  };
}
