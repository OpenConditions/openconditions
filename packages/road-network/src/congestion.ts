import { type AccessMode, type DirectionRef, sourceRecordId } from "@openconditions/model";
import { ROADS_SITUATION_KINDS } from "@openconditions/model-roads";
import type { BaselineMethod, FlowGeometry, Los } from "./measurements.js";

/** Who publishes a feed's readings: what its derived records credit. */
export interface ReadingSource {
  id: string;
  attribution: string;
  license: string;
  licenseUrl?: string;
  /** Upper-case ISO 3166-1 alpha-2; absent for a feed of several countries. */
  country?: string;
  accessMode?: AccessMode;
}

/** What a derived congestion situation is drafted from. */
export interface CongestionBasis {
  site: string;
  line?: string;
  geometry: FlowGeometry;
  at: string;
  los: Los;
  /** When the poll fetched the reading. */
  fetchedAt: string;
  freeFlowSource?: BaselineMethod;
  direction?: DirectionRef;
}

/** How long derived congestion holds without a poll deriving it again: a flow reading's freshness window. */
const CONGESTION_LIFETIME_MS = 15 * 60 * 1000;

const deriveSeverity = ROADS_SITUATION_KINDS.find(
  ({ code }) => code === "congestion",
)?.deriveSeverity;

/** The id of the congestion situation derived from a site, or from one line of it. */
export const congestionIdOf = (source: string, local: string): string =>
  sourceRecordId("situation", source, `${local}:congestion`);

/**
 * Congestion situations derived from sites whose level of service reached
 * queuing or worse: one per site line, located where the site is and naming
 * the site it was derived from. Congestion holds only while polls keep
 * deriving it: a poll that cannot (its baselines failed to load) leaves it in
 * place, and its expiry ends it after the readings' freshness window.
 */
export function congestionDrafts(
  bases: readonly CongestionBasis[],
  opts: { source: ReadingSource; format: string },
): Record<string, unknown>[] {
  const { source, format } = opts;
  return bases.map((b) => {
    const local = b.line ?? b.site;
    const subtype = b.los === "stationary" || b.los === "queuing" ? b.los : undefined;
    const classification = { type: "congestion", ...(subtype ? { subtype } : {}) };
    const label = deriveSeverity?.({ ...classification, effects: [] });
    const site = { class: "feature", id: sourceRecordId("feature", source.id, b.site) };
    return {
      id: congestionIdOf(source.id, local),
      class: "situation",
      kind: "congestion",
      ...classification,
      temporality: "live",
      planned: false,
      certainty: "unknown",
      severity: label === undefined ? { label: "unknown" } : { label, source: "derived" },
      validity: { status: "active", start: b.at },
      effects: [],
      details: {
        kind: "congestion",
        v: 1,
        los: subtype ?? "unknown",
        derivedFrom: site,
        ...(b.freeFlowSource !== undefined ? { freeFlowSource: b.freeFlowSource } : {}),
      },
      ...(format === "datex2-measured"
        ? { externalIds: [{ scheme: "datex:record", id: `${local}:congestion` }] }
        : {}),
      location: {
        geometry: b.geometry,
        extent: b.geometry.type === "Point" ? "point" : "linear",
        geometryOrigin: "source",
        fuzziness: "exact",
        ...(b.direction !== undefined ? { direction: b.direction } : {}),
        ...(source.country !== undefined ? { admin: { country: source.country } } : {}),
      },
      provenance: {
        origin: "derived",
        sourceId: source.id,
        sourceFormat: format,
        accessMode: source.accessMode ?? "bulk",
        recordId: `${local}:congestion`,
        derivedFrom: { records: [site], method: "los_threshold", version: "1" },
        attribution: {
          provider: source.attribution,
          license: source.license,
          ...(source.licenseUrl ? { licenseUrl: source.licenseUrl } : {}),
        },
        privacy: { class: "authoritative" },
      },
      freshness: {
        fetchedAt: b.fetchedAt,
        expiresAt: new Date(Date.parse(b.fetchedAt) + CONGESTION_LIFETIME_MS).toISOString(),
      },
    };
  });
}
