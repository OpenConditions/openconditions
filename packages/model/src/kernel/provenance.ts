import { z } from "zod";
import { AttributionPublisher, creditLicensingOf, Licensing } from "./licensing.js";
import { Iso8601, RecordRef, Sha256Hex, Text } from "./scalars.js";

export const GRANT_STATES = ["yes", "no", "unknown"] as const;
export const EVIDENCE_STATES = [
  "self_reported",
  "corroborated",
  "externally_resolved",
  "negated",
  "expired",
] as const;
export const ORIGINS = ["feed", "crowd", "federation", "derived"] as const;
export const ACCESS_MODES = ["bulk", "on_demand"] as const;
/** Writer-derived: `authoritative` = released as published by a feed, whatever the publisher's tier. */
export const PRIVACY_CLASSES = [
  "authoritative",
  "aggregate",
  "k_anon",
  "dp_noised",
  "crowd_pseudonym",
] as const;
export const MERGE_LINKS = ["same_record", "same_phenomenon", "same_asset"] as const;
export const RELATIONS = [
  "part_of",
  "monitors",
  "controls",
  "serves",
  "group",
  "next_occurrence",
  "first_occurrence",
  "related_work_zone",
  "caused_by",
  "detour_for",
  "supersedes",
  "update_of",
  "cancels",
  "related",
] as const;
export const TOMBSTONE_REASONS = [
  "expired",
  "withdrawn",
  "superseded",
  "cancelled",
  "rights_revoked",
  "rejected",
] as const;

/**
 * What kind of publisher a source is (the source registry's `tier`). Fusion
 * ranks sources by it, then crowd rows by evidence state.
 */
export const SOURCE_TIERS = ["authoritative", "operator", "aggregator", "community"] as const;
export type SourceTier = (typeof SOURCE_TIERS)[number];
export type AccessMode = (typeof ACCESS_MODES)[number];
/** The default fusion order, highest first; a property may declare its own order. */
export const FUSION_TIERS = [
  ...SOURCE_TIERS,
  "crowd_externally_resolved",
  "crowd_corroborated",
  "crowd_self_reported",
] as const;
export type FusionTier = (typeof FUSION_TIERS)[number];

/** Source ids: dash-joined lower-case slugs (the feed catalogue's region-first ids). */
export const SOURCE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * The wire format a record was read from, as the instance that read it names
 * it: a label of the parser, and `crowd` or `derived` for a record no parser
 * read. It is open, so an instance can hold a peer's record without the
 * peer's parser, and it says nothing of a record's rights or meaning.
 */
export const SourceFormat = z.string().max(64).regex(SOURCE_ID_PATTERN);
/** Instance ids may be hostnames: lower-case alphanumerics, dots and dashes. */
export const INSTANCE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
/** The sentinel source id of fused observation rows. */
export const FUSED_SOURCE_ID = "@fused";
/**
 * The sentinel source id of a public fusion: the fusion over a subject's
 * public contributors only, kept beside the `@fused` row when that one used
 * a contributor the public scope may not see.
 */
export const FUSED_PUBLIC_SOURCE_ID = "@fused-public";
/** Every fused row's source id. */
export const FUSED_SOURCE_IDS = [FUSED_SOURCE_ID, FUSED_PUBLIC_SOURCE_ID] as const;
export type FusedSourceId = (typeof FUSED_SOURCE_IDS)[number];
/** Whether a source id is a fused row's. */
export const isFusedSourceId = (sourceId: string): sourceId is FusedSourceId =>
  (FUSED_SOURCE_IDS as readonly string[]).includes(sourceId);

export const GrantState = z.enum(GRANT_STATES);
export const EvidenceState = z.enum(EVIDENCE_STATES);
export const InstanceId = z.string().regex(INSTANCE_ID_PATTERN);
/** Shared source identity contract for a record and its immutable public snapshot. */
const sourceIdentity = z.union([z.enum(FUSED_SOURCE_IDS), InstanceId.max(1000)]);

export const RoutingRights = z.strictObject({
  source_redistribution: GrantState,
  derived_redistribution: GrantState,
  commercial_use: GrantState,
  attribution_required: GrantState,
  retention: GrantState,
  evidence_origin: z.string().nullable(),
  evidence_version: z.string().nullable(),
  reviewed_at: z.string().nullable(),
});

const attributionBase = z.strictObject({
  provider: z.string().min(1),
  name: z.string().min(1).optional(),
  licensing: Licensing.optional(),
  publisher: AttributionPublisher.optional(),
  license: z.string().min(1),
  /** The provider's page for this data. */
  url: AttributionPublisher.shape.url,
  licenseUrl: AttributionPublisher.shape.url,
  parentSourceId: z.string().min(1).optional(),
  childSourceId: z.string().min(1).optional(),
  policyIds: z.array(z.string().min(1)).min(1).optional(),
  rights: RoutingRights.optional(),
});

function checkCreditCapacity(captured: z.infer<typeof attributionBase>, ctx: z.RefinementCtx) {
  try {
    creditLicensingOf(captured);
  } catch {
    ctx.addIssue({
      code: "custom",
      path: ["licenseUrl"],
      message: "captured licence link must fit the portable licensing evidence contract",
    });
  }
}
export const Attribution = attributionBase.superRefine(checkCreditCapacity);

/** Complete captured public credit fields; internal rights evidence is deliberately absent. */
export const PublicAttribution = attributionBase
  .pick({
    provider: true,
    name: true,
    licensing: true,
    publisher: true,
    license: true,
    url: true,
    licenseUrl: true,
    parentSourceId: true,
    childSourceId: true,
    policyIds: true,
  })
  .superRefine(checkCreditCapacity);
const publicAttributionFields = Object.keys(PublicAttribution.shape) as (keyof z.infer<
  typeof PublicAttribution
>)[];
/** A field projection, not validation on the hot reading path. */
export function publicAttributionOf(captured: Attribution): z.infer<typeof PublicAttribution> {
  return Object.fromEntries(
    publicAttributionFields.flatMap((key) =>
      captured[key] === undefined ? [] : [[key, captured[key]]],
    ),
  ) as z.infer<typeof PublicAttribution>;
}
export const UpstreamSource = z.strictObject({
  sourceId: sourceIdentity,
  attribution: PublicAttribution,
});

export const OriginHop = z.strictObject({
  instanceId: InstanceId,
  viaPeer: z.string().min(1).optional(),
  receivedAt: Iso8601,
});

/** A publisher an aggregating feed took the record from, credited with it. */
export const UpstreamPublisher = z
  .strictObject({
    source: UpstreamSource.optional(),
    publisher: z.string().min(1),
    licensing: Licensing.optional(),
    recordId: z.string().min(1).optional(),
    license: z.string().min(1).optional(),
    attribution: z.string().min(1).optional(),
  })
  .superRefine((upstream, ctx) => {
    if (upstream.source && upstream.license !== upstream.source.attribution.license)
      ctx.addIssue({
        code: "custom",
        path: ["license"],
        message: "captured source and upstream permission licences must agree",
      });
  });

export const MergedSource = z.strictObject({
  source: z.string().min(1),
  recordId: z.string().min(1),
  attribution: Attribution,
  /** The merged record's own upstream publishers, credited with its source. */
  upstream: z.array(UpstreamPublisher).min(1).optional(),
  link: z.enum(MERGE_LINKS).optional(),
});

export const Freshness = z.strictObject({
  /** The fetch that first delivered this content version; an identical re-fetch does not move it. */
  fetchedAt: Iso8601,
  expiresAt: Iso8601.optional(),
  staleAfter: Iso8601.optional(),
  /** Read-time joins from source_status, never hashed or persisted on the record. */
  sourceCheckedAt: Iso8601.optional(),
  freshnessWindowSec: z.number().int().positive().optional(),
  isStale: z.boolean().optional(),
});

export const Relation = z.strictObject({ ref: RecordRef, relation: z.enum(RELATIONS) });

export const EvidenceSummary = z.strictObject({
  state: EvidenceState,
  confidenceScore: z.number().min(0).max(1),
  routingEligible: z.boolean(),
  corroborations: z.number().int().nonnegative(),
  flaggedAt: Iso8601.optional(),
});

export const Tombstone = z.strictObject({ reason: z.enum(TOMBSTONE_REASONS), at: Iso8601 });

/** What kind of informant supplied a record's information (DATEX `SourceTypeEnum`, snake_cased). */
export const INFORMATION_SOURCE_TYPES = [
  "automobile_club_patrol",
  "camera_observation",
  "freight_vehicle_operator",
  "induction_loop_monitoring_station",
  "infrared_monitoring_station",
  "microwave_monitoring_station",
  "mobile_telephone_caller",
  "non_police_emergency_service_patrol",
  "other_information",
  "other_official_vehicle",
  "police_patrol",
  "private_breakdown_service",
  "public_and_private_utilities",
  "registered_motorist_observer",
  "road_authorities",
  "road_operator_patrol",
  "roadside_telephone_caller",
  "spotter_aircraft",
  "traffic_monitoring_station",
  "transit_operator",
  "vehicle_probe_measurement",
  "video_processing_monitoring_station",
] as const;

/**
 * Who or what the publisher says supplied the record's information (DATEX
 * `source`): a police patrol, a camera, a road authority. It is the
 * publisher's informant, not a publisher the record is credited to, which is
 * `upstream`. `reliable` is the publisher's own judgement of the informant.
 */
export const InformationSource = z
  .strictObject({
    type: z.enum(INFORMATION_SOURCE_TYPES).optional(),
    name: Text.optional(),
    /** The publisher's identifier of the informant. */
    id: z.string().min(1).optional(),
    /** ISO 3166-1 alpha-2. */
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    reliable: z.boolean().optional(),
  })
  .refine((s) => Object.keys(s).length > 0, { message: "an information source says something" });

/**
 * Stored provenance carries the writing instance; a parser draft never
 * asserts it. `attribution` stands in for {@link Attribution} where the
 * caller has validated it already.
 */
export function provenanceSchema<A extends z.ZodType = typeof Attribution>(
  stage: "draft" | "stored",
  attribution: A = Attribution as z.ZodType as A,
) {
  return z
    .strictObject({
      origin: z.enum(ORIGINS),
      /** feed id | "crowd" | instance id | "@fused" or "@fused-public" (fused observation rows only). */
      sourceId: sourceIdentity,
      sourceFormat: SourceFormat,
      accessMode: z.enum(ACCESS_MODES),
      /** Source-local id. */
      recordId: z.string().min(1),
      recordVersion: z.string().min(1).optional(),
      sourceUri: z.url().optional(),
      /** Publisher's record time; absent when the publisher gives none — never defaulted. */
      sourceUpdatedAt: Iso8601.optional(),
      attribution,
      upstream: z.array(UpstreamPublisher).min(1).optional(),
      informationSource: InformationSource.optional(),
      rawRef: z
        .strictObject({
          hash: Sha256Hex,
          part: z.string().min(1).optional(),
          pointer: z.string().min(1).optional(),
        })
        .optional(),
      instanceId: stage === "stored" ? InstanceId : z.never().optional(),
      originChain: z.array(OriginHop).min(1).optional(),
      mergedSources: z.array(MergedSource).min(1).optional(),
      derivedFrom: z
        .strictObject({
          records: z.array(RecordRef).min(1),
          method: z.string().min(1),
          version: z.string().min(1),
        })
        .optional(),
      /** Local rows only, stripped at every egress. */
      reporter: z
        .strictObject({ keyId: z.string().min(1), reputation: z.number().optional() })
        .optional(),
      privacy: z.strictObject({
        class: z.enum(PRIVACY_CLASSES),
        kAnonymity: z.number().int().min(2).optional(),
        dpEpsilon: z.number().positive().optional(),
        dpDelta: z.number().min(0).lt(1).optional(),
      }),
    })
    .superRefine((p, ctx) => {
      if (p.origin === "feed" && !SOURCE_ID_PATTERN.test(p.sourceId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sourceId"],
          message: "a feed record's sourceId must be a source id ([a-z0-9-]+)",
        });
      }
      if (p.origin === "crowd" && p.sourceId !== "crowd") {
        ctx.addIssue({
          code: "custom",
          path: ["sourceId"],
          message: 'a crowd record\'s sourceId is "crowd"',
        });
      }
      if (isFusedSourceId(p.sourceId) && p.origin !== "derived") {
        ctx.addIssue({
          code: "custom",
          path: ["origin"],
          message: 'fused rows ("@fused", "@fused-public") have origin "derived"',
        });
      }
    });
}

export type GrantState = z.infer<typeof GrantState>;
export type EvidenceState = z.infer<typeof EvidenceState>;
export type RoutingRights = z.infer<typeof RoutingRights>;
export type Attribution = z.infer<typeof Attribution>;
export type PublicAttribution = z.infer<typeof PublicAttribution>;
export type UpstreamSource = z.infer<typeof UpstreamSource>;
export type OriginHop = z.infer<typeof OriginHop>;
export type MergedSource = z.infer<typeof MergedSource>;
export type Freshness = z.infer<typeof Freshness>;
export type Relation = z.infer<typeof Relation>;
export type EvidenceSummary = z.infer<typeof EvidenceSummary>;
export type Tombstone = z.infer<typeof Tombstone>;
export type InformationSource = z.infer<typeof InformationSource>;
export type PrivacyClass = (typeof PRIVACY_CLASSES)[number];
