import {
  RECORD_CLASSES,
  type RecordClass,
  SOURCE_ID_PATTERN,
  sha256Hex,
} from "@openconditions/model";
import { z } from "zod";
import { sortedKeys } from "../sorted-keys.js";

/** The one protocol version this build speaks. */
export const PROTOCOL_VERSION = "0.4";

/** Crowd evidence a subscriber can ask for, weakest first. */
export const EVIDENCE_TIERS = ["self_reported", "corroborated", "externally_resolved"] as const;
export type EvidenceTier = (typeof EVIDENCE_TIERS)[number];

/** Crowd records reach a subscriber once corroborated, unless it asks for less. */
export const DEFAULT_MIN_EVIDENCE_TIER: EvidenceTier = "corroborated";

/**
 * What a subscriber can rely on for a record class. `current` is what holds
 * now: changes between two reads may never be seen. `events` adds the ordered
 * changes the publisher journalled, with every gap reported. `every_value`
 * would be each value ever published. No product offers it, and it is part of
 * the contract so that a subscriber asking for it is refused by name.
 */
export const GUARANTEES = ["current", "events", "every_value"] as const;
export type Guarantee = (typeof GUARANTEES)[number];

/**
 * What the subscriber does with the records. `routing` is live routing, which
 * needs the measured extent of each reading and its matched parent.
 */
export const USES = ["display", "alerts", "routing"] as const;
export type Use = (typeof USES)[number];

/** A source id as a catalogue names it. */
export const SourceId = z.string().max(200).regex(SOURCE_ID_PATTERN);

/** Bytes one selection takes at most, as its JSON is sent. */
export const SELECTION_MAX_BYTES = 4096;

/** A vocabulary code: a kind or a property. */
const Code = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_.-]*$/);

const Longitude = z.number().min(-180).max(180);
const Latitude = z.number().min(-90).max(90);

/**
 * `[west, south, east, north]` in degrees. West of more than east crosses the
 * antimeridian. A record is in the area when its geometry meets it, the
 * boundary included; the box around a geometry never decides it.
 */
export const Area = z
  .tuple([Longitude, Latitude, Longitude, Latitude])
  .refine(([w, s, e, n]) => s < n && w !== e, {
    message: "an area is [west, south, east, north] with south below north and west unlike east",
  });
export type Area = z.output<typeof Area>;

/** Distinct codes in one order, so a selection has one spelling. */
const codes = z
  .array(Code)
  .min(1)
  .max(200)
  .transform((values) => [...new Set(values)].sort());

/**
 * What a subscriber asks for of one source, and what a grant binds. The
 * coverage names each class with the guarantee the subscriber accepts for it,
 * so current-only coverage is always accepted by name.
 */
export const Selection = z
  .strictObject({
    source: SourceId,
    coverage: z
      .partialRecord(z.enum(RECORD_CLASSES), z.enum(GUARANTEES))
      .refine((coverage) => Object.keys(coverage).length > 0, {
        message: "a selection covers at least one record class",
      }),
    /** Kinds of situations, features and offers; all of them when absent. */
    kinds: codes.optional(),
    /** Properties of readings, required with observations. */
    properties: codes.optional(),
    area: Area.optional(),
    minEvidenceTier: z.enum(EVIDENCE_TIERS).optional(),
    uses: z
      .array(z.enum(USES))
      .min(1)
      .transform((uses) => USES.filter((use) => uses.includes(use)))
      .optional(),
  })
  .refine((s) => (s.coverage.observation === undefined) === (s.properties === undefined), {
    path: ["properties"],
    message: "properties are named with observations, and only with them",
  })
  .refine((s) => Buffer.byteLength(JSON.stringify(s), "utf8") <= SELECTION_MAX_BYTES, {
    message: `a selection takes at most ${SELECTION_MAX_BYTES} bytes`,
  });
export type Selection = z.output<typeof Selection>;

/** The record classes a selection covers, in the order a walk reads them. */
export function classesOf(selection: Selection): RecordClass[] {
  return RECORD_CLASSES.filter((cls) => selection.coverage[cls] !== undefined);
}

/** The classes a selection wants the ordered events of. */
export function eventClassesOf(selection: Selection): RecordClass[] {
  return RECORD_CLASSES.filter((cls) => selection.coverage[cls] === "events");
}

/** Names a selection: equal selections have equal hashes, however they were written. */
export function selectionHash(selection: Selection): string {
  return sha256Hex(JSON.stringify(sortedKeys(Selection.parse(selection)))).slice(0, 32);
}

/** Why a publisher does not grant a selection. */
export const REFUSALS = [
  "unknown_source",
  "not_published",
  "guarantee_unsupported",
  "events_not_journalled",
  "use_unsupported",
  "too_many_selections",
  "invalid_selection",
] as const;
export type Refusal = (typeof REFUSALS)[number];

/** The evidence tiers a crowd record may have to reach the subscriber. */
export function admittedEvidence(selection: Pick<Selection, "minEvidenceTier">): EvidenceTier[] {
  return EVIDENCE_TIERS.slice(
    EVIDENCE_TIERS.indexOf(selection.minEvidenceTier ?? DEFAULT_MIN_EVIDENCE_TIER),
  );
}
