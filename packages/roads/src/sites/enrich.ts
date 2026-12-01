import {
  classifySegmentSeverity,
  computeNetDelay,
  type IrregularityLevel,
  quantizeTypicalSpeedKph,
} from "@openconditions/core";
import { type DirectionRef, subjectKey } from "@openconditions/model";
import type { FlowBaseline, FlowOutput, TypicalSiteBaseline } from "../flow-output.js";
import { type FlowGeometry, LOS, losFromSpeedRatio, QUEUING_LOS, SPEED } from "../flow-reading.js";
import type { SourceDescriptor } from "../types.js";
import { congestionDrafts } from "./assemble.js";

type Draft = Record<string, unknown>;

interface Subject {
  kind: "feature";
  featureId: string;
  componentKey?: string;
}

/**
 * Applies stored free-flow baselines, keyed by subject key, to the site
 * speeds a feed left unclassified: a site-level `traffic.speed` with no
 * baseline of its own and no level of service the source states. The
 * reading's baseline gains the free-flow speed, its method, the ratio and the
 * level the ratio gives; a level of queuing or worse drafts a derived
 * congestion situation, which replaces one of the same id.
 */
export function enrichDrafts(
  output: FlowOutput,
  baselines: ReadonlyMap<string, FlowBaseline>,
  opts: { source: SourceDescriptor; format: string },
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
      const location = o["location"] as { geometry: FlowGeometry; direction?: DirectionRef };
      derivedUpstream.set(
        `oc:situation:${source.id}:${subject.featureId.slice(prefix.length)}:congestion`,
        upstream,
      );
      congestion.push({
        site: subject.featureId.slice(prefix.length),
        geometry: location.geometry,
        at: (time.instant ?? time.end)!,
        los,
        fetchedAt: (o["freshness"] as { fetchedAt: string }).fetchedAt,
        freeFlowSource: baseline.method,
        ...(location.direction !== undefined ? { directionRef: location.direction } : {}),
      });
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

function dedupeSortedUpstream(
  existing: NonNullable<FlowBaseline["upstream"]>,
  added: NonNullable<FlowBaseline["upstream"]>,
): NonNullable<FlowBaseline["upstream"]> {
  const byKey = new Map<string, NonNullable<FlowBaseline["upstream"]>[number]>();
  for (const item of [...existing, ...added]) {
    const key = JSON.stringify(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}

/**
 * Enriches derived `congestion@1.1` situation drafts (both parser-native queues
 * and `enrichDrafts` fallback queues) with low-churn same-source typical speed
 * context (`typicalSpeed` quantized to 5 km/h, conservative `irregularityLevel`,
 * and `holidayAdjusted`). Returns `output` unchanged when no congestion draft
 * matches a site in `typicals`.
 */
export function enrichCongestionDraftsWithTypicals(
  output: FlowOutput,
  typicals: ReadonlyMap<string, TypicalSiteBaseline>,
): FlowOutput {
  if (typicals.size === 0 || output.situations.length === 0) return output;

  const liveSpeedByKey = new Map<string, number>();
  for (const o of output.observations) {
    const subject = o["subject"] as Subject | undefined;
    const result = o["result"] as { type?: string; value?: number } | undefined;
    if (
      o["property"] === SPEED &&
      subject?.componentKey === undefined &&
      result?.type === "quantity" &&
      typeof result.value === "number" &&
      Number.isFinite(result.value)
    ) {
      const key = subjectKey(o as Parameters<typeof subjectKey>[0]);
      liveSpeedByKey.set(key, result.value);
    }
  }

  let changed = false;
  const situations = output.situations.map((s) => {
    if (s["kind"] !== "congestion") return s;
    const details = s["details"] as Draft | undefined;
    const derivedFrom = details?.["derivedFrom"] as { class?: string; id?: string } | undefined;
    if (derivedFrom?.class !== "feature" || typeof derivedFrom.id !== "string") return s;

    const key = `feature:${derivedFrom.id}`;
    const typ = typicals.get(key);
    if (!typ || !Number.isFinite(typ.speedP50Kph) || typ.speedP50Kph <= 0) return s;

    const quantizedKph = quantizeTypicalSpeedKph(typ.speedP50Kph);
    const quantizedP25Kph =
      Number.isFinite(typ.speedP25Kph) && typ.speedP25Kph > 0
        ? quantizeTypicalSpeedKph(typ.speedP25Kph)
        : null;
    const liveKph = liveSpeedByKey.get(key);
    let irregularityLevel: IrregularityLevel | undefined;
    if (liveKph !== undefined && quantizedKph >= 15) {
      // Quantize live speed to 5 km/h buckets (preserving true <5 km/h standstill)
      // so 1–2 km/h jitter around a threshold does not churn situation revisions.
      const evalLiveKph = liveKph < 5 ? liveKph : quantizeTypicalSpeedKph(liveKph);
      const delay = computeNetDelay(evalLiveKph, quantizedKph, 1000);
      const belowP25 = quantizedP25Kph === null || evalLiveKph < quantizedP25Kph;
      if (
        delay !== null &&
        delay.typicalRatio <= 0.65 &&
        quantizedKph - evalLiveKph >= 15 &&
        delay.delayRateSecPerKm >= 45 &&
        belowP25
      ) {
        irregularityLevel = classifySegmentSeverity(
          "highway",
          evalLiveKph,
          1000,
          delay.projectedDelaySec,
          delay.delayRateSecPerKm,
        );
      }
    }

    const nextDetails: Draft = {
      ...details,
      typicalSpeed: { value: quantizedKph, unit: "km/h" },
      ...(irregularityLevel !== undefined ? { irregularityLevel } : {}),
      ...(typ.holidayAdjusted ? { holidayAdjusted: true } : {}),
    };

    const provenance = (s["provenance"] as Draft | undefined) ?? {};
    const existingUpstream =
      (provenance["upstream"] as NonNullable<FlowBaseline["upstream"]> | undefined) ?? [];
    const nextUpstream =
      typ.upstream && typ.upstream.length > 0
        ? dedupeSortedUpstream(existingUpstream, typ.upstream)
        : existingUpstream;

    changed = true;
    return {
      ...s,
      details: nextDetails,
      ...(nextUpstream.length > 0 ? { provenance: { ...provenance, upstream: nextUpstream } } : {}),
    };
  });

  return changed ? { ...output, situations } : output;
}
