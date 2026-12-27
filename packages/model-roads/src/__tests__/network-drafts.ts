import { buildRegistry, kernelModule, observationId } from "@openconditions/model";
import { expect } from "vitest";
import { roadsModule } from "../module.js";

export const registry = buildRegistry([kernelModule, roadsModule]);
export const m = (value: number) => ({ value, unit: "m" });

export function draftsFor(profile: {
  sourceId: string;
  coordinates: [number, number];
  attribution: { provider: string; license: string };
  fetchedAt: string;
  observedAt: string;
}) {
  const base = (cls: "feature" | "observation" | "offer", localId: string) => ({
    id: `oc:${cls}:${profile.sourceId}:${localId}`,
    temporality: cls === "observation" ? "live" : "static",
    location: {
      geometry: { type: "Point", coordinates: [...profile.coordinates] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: profile.sourceId,
      sourceFormat: "datex2",
      accessMode: "bulk",
      recordId: localId,
      attribution: { ...profile.attribution },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: profile.fetchedAt },
  });

  const feature = (kind: string, localId: string, details: object, extra: object = {}) => ({
    ...base("feature", localId),
    class: "feature",
    kind,
    lifecycle: "operational",
    details: { kind, v: 1, ...details },
    ...extra,
  });

  function observation(
    subject: { id: string; componentKey?: string },
    property: string,
    result: unknown,
    qualifiers?: Record<string, unknown>,
  ) {
    const draft = {
      ...base("observation", "x"),
      class: "observation",
      kind: "observation",
      property,
      subject: {
        kind: "feature" as const,
        featureId: subject.id,
        ...(subject.componentKey === undefined ? {} : { componentKey: subject.componentKey }),
      },
      ...(qualifiers === undefined ? {} : { qualifiers }),
      result,
      phenomenonTime: { instant: profile.observedAt },
      aggregation: "instantaneous",
    };
    return { ...draft, id: observationId(profile.sourceId, draft) };
  }

  return { base, feature, observation };
}

export const { base, feature, observation } = draftsFor({
  sourceId: "no-nvdb",
  coordinates: [7.0547757, 60.89309225],
  attribution: { provider: "Statens vegvesen", license: "NLOD-2.0" },
  fetchedAt: "2026-09-29T21:10:00Z",
  observedAt: "2026-09-29T21:00:00Z",
});

export function expectValid(record: unknown) {
  const result = registry.validateDraft(record);
  expect(result.ok, result.ok ? undefined : JSON.stringify(result.issues, null, 2)).toBe(true);
}
