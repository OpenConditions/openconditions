import type { ChargingCatalogFeed } from "@openconditions/charging";
import { observationId, type Registry, sealRecord } from "@openconditions/model";

export type Draft = Record<string, unknown>;

/** Seals every record and reports which drafts failed and why. */
export function sealAllAt(registry: Registry, recordedAt: string) {
  return (records: readonly Draft[]) =>
    records.flatMap((r) => {
      const sealed = sealRecord(registry, r, {
        instanceId: "fit.example",
        revision: 1,
        recordedAt,
      });
      return sealed.ok ? [] : [{ id: r["id"], issues: sealed.issues }];
    });
}

export function provenance(
  sourceId: string,
  sourceFormat: string,
  recordId: string,
  provider: string,
  license: string,
) {
  return {
    origin: "feed",
    sourceId,
    sourceFormat,
    accessMode: "bulk",
    recordId,
    attribution: { provider, license },
    privacy: { class: "authoritative" },
  };
}

export const point = (lon: number, lat: number) => ({
  geometry: { type: "Point", coordinates: [lon, lat] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
});

export type Feature = {
  id: string;
  location: Draft & { geometry: unknown };
  provenance: ReturnType<typeof provenance> & { recordVersion?: string };
  freshness?: { fetchedAt: string; expiresAt?: string };
};

export function featuresAt(fetchedAt: string) {
  return (
    prov: Feature["provenance"],
    kind: string,
    location: Feature["location"],
    rest: Draft,
    localId = prov.recordId,
  ): Draft & Feature => ({
    id: `oc:feature:${prov.sourceId}:${localId}`,
    class: "feature",
    kind,
    temporality: "static",
    location,
    provenance: prov,
    freshness: { fetchedAt },
    lifecycle: "operational",
    ...rest,
  });
}

interface Reading {
  property: string;
  result: unknown;
  at: string | { instant: string } | { start: string; end: string };
  componentKey?: string;
  qualifiers?: Record<string, unknown>;
  aggregation?: string;
  quality?: object;
  baseline?: unknown;
  location?: Feature["location"];
}

export function observationsAt(fetchedAt: string) {
  return (feature: Feature, o: Reading): Draft => {
    const draft = {
      class: "observation",
      kind: "observation",
      property: o.property,
      temporality: "live",
      location: o.location ?? feature.location,
      provenance: feature.provenance,
      freshness: feature.freshness ?? { fetchedAt },
      subject: {
        kind: "feature" as const,
        featureId: feature.id,
        ...(o.componentKey === undefined ? {} : { componentKey: o.componentKey }),
      },
      ...(o.qualifiers === undefined ? {} : { qualifiers: o.qualifiers }),
      result: o.result,
      phenomenonTime: typeof o.at === "string" ? { instant: o.at } : o.at,
      aggregation: o.aggregation ?? "instantaneous",
      ...(o.quality === undefined ? {} : { quality: o.quality }),
      ...(o.baseline === undefined ? {} : { baseline: o.baseline }),
    };
    return { id: observationId(feature.provenance.sourceId, draft), ...draft };
  };
}

/** `de-bw-mobidata-charging`: the fields its records take from the feed. */
export const ocpdbFeed = {
  id: "de-bw-mobidata-charging",
  format: "ocpi",
  region: "de",
  license: "DL-DE-BY-2.0",
  licenseUrl: "https://www.govdata.de/dl-de/by-2-0",
  attribution: "MobiData BW (NVBW), Datenlizenz Deutschland – Namensnennung – Version 2.0",
} as ChargingCatalogFeed;
