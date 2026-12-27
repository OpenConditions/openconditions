import { readFileSync } from "node:fs";
import path from "node:path";
import { observationId } from "@openconditions/model";
import { registry } from "./crowd-fixtures.integration.js";

type Rec = Record<string, unknown>;

const MODEL_TESTS = path.resolve(
  import.meta.dirname,
  "../../../../packages/model-registry/src/__tests__",
);
const json = <T>(file: string): T => JSON.parse(readFileSync(path.join(MODEL_TESTS, file), "utf8"));

interface OcpdbLocation {
  id: string;
  source: string;
  original_id: string;
  coordinates: { latitude: number; longitude: number };
  evses: { uid: string; evse_id?: string; status: string; last_updated: string }[];
}

export const point = (lon: number, lat: number) => ({
  geometry: { type: "Point", coordinates: [lon, lat] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
});

/** One OCPDB location as a charging site draft and its charge points' statuses. */
export function chargingSite(
  loc: OcpdbLocation,
  fetchedAt: string,
  authority = `de-bw-mobidata-charging/${loc.source}`,
) {
  const id = `oc:feature:de-bw-mobidata-charging:${loc.id}`;
  const provenance = {
    origin: "feed",
    sourceId: "de-bw-mobidata-charging",
    sourceFormat: "ocpi",
    accessMode: "bulk",
    recordId: loc.id,
    attribution: { provider: "MobiData BW", license: "CC-BY-4.0" },
    privacy: { class: "authoritative" },
  };
  const location = point(loc.coordinates.longitude, loc.coordinates.latitude);
  const feature: Rec = {
    id,
    class: "feature",
    kind: "charging_site",
    temporality: "static",
    lifecycle: "operational",
    location,
    externalIds: [{ scheme: "provider", id: loc.id, authority }],
    provenance,
    freshness: { fetchedAt },
    components: loc.evses.map((evse) => ({
      key: evse.uid,
      kind: "evse",
      details: { kind: "evse", v: 1, uid: evse.uid },
    })),
    details: { kind: "charging_site", v: 1 },
  };
  // A register's `STATIC` row has no live state: no reading. A live state is
  // read as of the fetch, as the charging parser reads it: the feed states it
  // again on every poll, so its own change time is not the reading's.
  const statuses = loc.evses.flatMap((evse) => {
    if (evse.status === "STATIC") return [];
    const draft: Rec = {
      class: "observation",
      kind: "observation",
      property: "charging.evse_status",
      temporality: "live",
      location,
      provenance,
      freshness: { fetchedAt },
      subject: { kind: "feature", featureId: id, componentKey: evse.uid },
      result: {
        type: "category",
        value: registry.crosswalk.value("evse_status", "ocpi", evse.status) ?? "unknown",
        vocabulary: "evse_status",
      },
      phenomenonTime: { instant: fetchedAt },
      aggregation: "instantaneous",
    };
    return [{ id: observationId("de-bw-mobidata-charging", draft as never), ...draft }];
  });
  return { feature, statuses };
}

/** The draft a sealed golden record was made from. */
export function draftOf(sealed: Rec): Rec {
  const {
    canonicalId: _c,
    domain: _d,
    revision: _r,
    recordedAt: _t,
    contentHash: _h,
    ...draft
  } = sealed;
  const { instanceId: _i, ...provenance } = draft["provenance"] as Rec;
  return { ...draft, provenance };
}

/** MobiData BW charge points (CC BY 4.0), one live site and its register counterpart. */
export function chargingPair(authority?: string) {
  const { items } = json<{ items: OcpdbLocation[] }>("fixtures/crowd/ocpdb-luisenstrasse-2f.json");
  const [live, register] = items.map((item) =>
    chargingSite(item, "2026-10-01T06:40:00.000Z", authority),
  );
  if (!live || !register) throw new Error("expected a live and a register site");
  return { live, register };
}

export function lorenzLocation() {
  const { items } = json<{ items: OcpdbLocation[] }>(
    "fixtures/facilities/ocpdb-charging-karlsruhe.json",
  );
  return items.find((item) => item.id === "309444")!;
}

/** Fresh copies of the ministry's stations and prices (MINETUR, CC BY 4.0). */
export function fuelRecords() {
  return json<Rec[]>("golden/facilities.json").filter(
    (r) => (r["provenance"] as Rec)["sourceId"] === "es-minetur-fuel",
  );
}

export function fuelStation(records: Rec[]) {
  return records.find((r) => r["id"] === "oc:feature:es-minetur-fuel:3119")!;
}

export function e5Price(records: Rec[], station: Rec) {
  return records.find(
    (r) =>
      r["class"] === "observation" &&
      (r["subject"] as Rec)["componentKey"] === "e5" &&
      (r["subject"] as Rec)["featureId"] === station["id"],
  )!;
}
