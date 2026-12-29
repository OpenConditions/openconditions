import { type EffectState, effectStateAt } from "@openconditions/model";
import { projectionEffects } from "./export-validity.js";
import {
  recordCollection,
  type RecordCollection as SituationFeatureCollection,
} from "./geojson-collection.js";
import { geoJsonLdContext, recordIri } from "./geojson-ld.js";
import type { FeedInfo } from "./types.js";

type Rec = Record<string, unknown>;

/** An effect's state at the instant a collection was evaluated for. */
export interface EffectStateAt {
  state: EffectState;
  nextTransitionAt: string | null;
}

/** State by effect id at `at`, optionally limiting transitions to `throughMs` inclusive. */
export function effectStatesAt(
  situation: Rec,
  at: Date,
  throughMs = Infinity,
): Record<string, EffectStateAt> {
  return Object.fromEntries(
    projectionEffects(situation).map(({ effect, validity }) => [
      effect.id,
      effectStateAt(effect, validity, at, throughMs),
    ]),
  );
}

/** The earliest effect change after `at`, optionally through `throughMs` inclusive. */
export function nextEffectTransition(
  situations: readonly Rec[],
  at: Date,
  throughMs = Infinity,
): string | null {
  let best: string | null = null;
  let earliest = Infinity;
  for (const situation of situations) {
    for (const { nextTransitionAt } of Object.values(effectStatesAt(situation, at, throughMs))) {
      if (nextTransitionAt === null) continue;
      const instant = Date.parse(nextTransitionAt);
      if (instant < earliest) {
        earliest = instant;
        best = nextTransitionAt;
      }
    }
  }
  return best;
}

export type { SituationFeatureCollection };

export interface SituationGeoJsonOptions {
  /** The instant effect states are evaluated at. Default now. */
  at?: Date;
  next?: string | null;
}

/**
 * Situations as a GeoJSON FeatureCollection: each record as a feature whose
 * geometry is its location's, whose properties are the record itself (its
 * location without the geometry the feature already carries), plus the state
 * of each effect at `at`. Records are never rebuilt, only wrapped; a
 * geometry is only put in the form RFC 7946 asks of a producer
 * (`rfc7946Geometry`).
 */
export function situationsToGeoJSON(
  situations: readonly Rec[],
  info: FeedInfo = {},
  opts: SituationGeoJsonOptions = {},
): SituationFeatureCollection {
  const at = opts.at ?? new Date();
  return recordCollection(situations, info, opts.next, (situation) => ({
    effectStates: effectStatesAt(situation, at),
  }));
}

/** The schema.org and SOSA terms a situation's fields map to. */
const CONTEXT = geoJsonLdContext({
  kind: "oc:kind",
  subtype: "oc:subtype",
  severity: "oc:severity",
  certainty: "oc:certainty",
  validity: "oc:validity",
  effects: "oc:effects",
  // Keyed by effect id: each state names its effect (`oc:effect`) rather than
  // a property. The index is a term, which processors compact back to a key.
  effectStates: { "@id": "oc:effectStates", "@container": "@index", "@index": "effect" },
  headline: "schema:headline",
  description: "schema:description",
  provenance: "oc:provenance",
  recordedAt: "schema:dateModified",
});

export type SituationJsonLdCollection = SituationFeatureCollection & { "@context": unknown };

/**
 * Situations as GeoJSON-LD: the GeoJSON collection with a schema.org/SOSA
 * `@context`, each feature identified by its record's IRI and typed a
 * `schema:SpecialAnnouncement`, so semantic-web, research and search-index
 * consumers can read it as RDF. The record id stays in the properties.
 */
export function situationsToJsonLd(
  situations: readonly Rec[],
  info: FeedInfo = {},
  opts: SituationGeoJsonOptions = {},
): SituationJsonLdCollection {
  const fc = situationsToGeoJSON(situations, info, opts);
  return {
    "@context": CONTEXT,
    ...fc,
    features: fc.features.map((f) => ({
      ...f,
      id: recordIri(f.id),
      "@type": "schema:SpecialAnnouncement",
    })) as SituationFeatureCollection["features"],
  };
}
