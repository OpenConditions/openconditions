import { isDeepStrictEqual } from "node:util";
import { type DirectionRef, subjectKey } from "@openconditions/model";
import { congestionDrafts, congestionIdOf, type ReadingSource } from "./congestion.js";
import {
  type FlowBaseline,
  type FlowGeometry,
  type FlowOutput,
  LOS,
  losFromSpeedRatio,
  QUEUING_LOS,
  SPEED,
} from "./measurements.js";

type Draft = Record<string, unknown>;

interface Subject {
  kind: "feature";
  featureId: string;
  componentKey?: string;
}

/**
 * Applies stored free-flow baselines, keyed by subject key
 * (`feature:<featureId>`), to the site speeds a poll left unclassified: a
 * site-level `traffic.speed` with no baseline of its own and no level of
 * service the source states. The reading's baseline gains the free-flow speed,
 * its method, the ratio and the level the ratio gives; a level of queuing or
 * worse drafts a derived congestion situation, which replaces one of the same
 * id. Returns the enriched output; the input is not changed.
 */
export function enrichReadings(
  output: FlowOutput,
  baselines: ReadonlyMap<string, FlowBaseline>,
  opts: { source: ReadingSource; format: string },
): FlowOutput {
  const { source } = opts;
  const stated = new Set(
    output.observations
      .filter((o) => o["property"] === LOS)
      .map((o) => subjectKey(o as Parameters<typeof subjectKey>[0])),
  );
  const prefix = `oc:feature:${source.id}:`;
  const congestion: Parameters<typeof congestionDrafts>[0][number][] = [];
  const derivedUpstream = new Map<string, FlowBaseline["upstream"]>();
  let changed = false;
  const observations = output.observations.map((o) => {
    const subject = o["subject"] as Subject;
    const result = o["result"] as { type: string; value?: number };
    if (
      o["property"] !== SPEED ||
      subject.componentKey !== undefined ||
      o["baseline"] !== undefined ||
      result.type !== "quantity" ||
      result.value === undefined
    ) {
      return o;
    }
    const key = subjectKey(o as Parameters<typeof subjectKey>[0]);
    const baseline = baselines.get(key);
    if (stated.has(key) || baseline === undefined || !(baseline.freeFlowKph > 0)) return o;
    if (baseline.location !== undefined && !isDeepStrictEqual(baseline.location, o["location"]))
      return o;
    const ratio = result.value / baseline.freeFlowKph;
    const los = losFromSpeedRatio(ratio);
    changed = true;
    const provenance = o["provenance"] as Draft;
    const upstream = [
      ...((provenance["upstream"] as NonNullable<FlowBaseline["upstream"]>) ?? []),
      ...(baseline.upstream ?? []),
    ];
    if (QUEUING_LOS.has(los) && subject.featureId.startsWith(prefix)) {
      const time = o["phenomenonTime"] as { instant?: string; end?: string };
      const at = time.instant ?? time.end;
      if (at !== undefined) {
        const location = o["location"] as { geometry: FlowGeometry; direction?: DirectionRef };
        const site = provenance["recordId"] as string;
        derivedUpstream.set(congestionIdOf(source.id, site), upstream);
        congestion.push({
          site,
          geometry: location.geometry,
          at,
          los,
          fetchedAt: (o["freshness"] as { fetchedAt: string }).fetchedAt,
          freeFlowSource: baseline.method,
          ...(location.direction !== undefined ? { direction: location.direction } : {}),
        });
      }
    }
    return {
      ...o,
      ...(upstream.length ? { provenance: { ...provenance, upstream } } : {}),
      baseline: {
        freeFlow: { value: baseline.freeFlowKph, unit: "km/h" },
        source: baseline.method,
        ratio,
        los,
      },
    } as Draft;
  });
  if (!changed) return output;
  const derived = congestionDrafts(congestion, opts).map((draft) => {
    const upstream = derivedUpstream.get(String(draft["id"]));
    return upstream?.length
      ? { ...draft, provenance: { ...(draft["provenance"] as Draft), upstream } }
      : draft;
  });
  const ids = new Set(derived.map((d) => d["id"]));
  return {
    features: output.features,
    observations,
    situations: [...output.situations.filter((s) => !ids.has(s["id"])), ...derived],
  };
}
