import { syncSources } from "@openconditions/storage";
import type postgres from "postgres";
import { situationId } from "./record-fixtures.js";

export const SOURCE = "nl-ndw-events";

export async function syncNdwSource(sql: postgres.Sql) {
  await syncSources(sql, [
    {
      id: SOURCE,
      domain: "roads",
      format: "datex2",
      product: "events",
      tier: "authoritative",
      country: "NL",
      operator: "NDW",
      license: "CC0-1.0",
      attribution: "NDW",
      restricted: false,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    },
  ]);
}

/** An unsealed feed draft. The write seam seals it for the publishing instance. */
export function situationDraft(
  local: string,
  {
    kind = "incident",
    headline = local,
    validityEnd,
  }: {
    kind?: "incident" | "roadworks";
    headline?: string;
    validityEnd?: string;
  } = {},
) {
  return {
    id: situationId(local),
    class: "situation",
    kind,
    type: kind === "incident" ? "obstruction" : "works",
    temporality: "live",
    planned: kind === "roadworks",
    certainty: "observed",
    severity: { label: "moderate", source: "derived" },
    headline: [{ lang: "en", text: headline }],
    validity: {
      status: "active",
      start: "2026-07-13T09:00:00Z",
      ...(validityEnd !== undefined ? { end: validityEnd } : {}),
    },
    effects: [],
    details: { kind, v: 1 },
    location: {
      geometry: { type: "Point", coordinates: [5.1, 52.1] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: SOURCE,
      sourceFormat: "datex2",
      accessMode: "bulk",
      recordId: local,
      attribution: { provider: "NDW", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: new Date().toISOString() },
  };
}
