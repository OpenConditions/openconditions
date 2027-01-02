import {
  CREDENTIAL_PURPOSES,
  DECISION_OUTCOMES,
  FEED_BLOCKS,
  INGEST_ROLES,
  RECOVERY_ORIGINS,
} from "@openconditions/core/server";
import { credentialSetupSchema, DATA_USES } from "@openconditions/ingest-framework";
import { HISTORY_WORK } from "@openconditions/storage";
import { z } from "zod";
import type { Denial } from "../acquisition/deny.js";
import type { CapacityPreview } from "../capacity/estimate.js";
import { capacitySchema } from "../capacity/limits.js";
import { STOPPING_LIMITS } from "../capacity/over-limit.js";
import { HOLD_REASONS } from "../capacity/reservations.js";
import { QUALIFICATION_STATES } from "../capacity/trials.js";
import {
  type AccountStanding,
  accountSchema,
  credentialsChangeSchema,
  grantImportSchema,
  type LoginStart,
  loginAnswerSchema,
} from "../instance/accounts.js";
import {
  type Change,
  changeSchema,
  configurationFileSchema,
  feedOptionsSchema,
  retainedFeed,
  retainedIdsSchema,
} from "../instance/configuration.js";
import type { Decision } from "../instance/decisions.js";
import type { FeedDetail, FeedView } from "../instance/feeds.js";
import type { Intake } from "../instance/intake.js";
import { PRESET_NAMES } from "../instance/presets.js";
import type { Preview } from "../instance/preview.js";
import { FEED_ADOPTIONS, type InstanceStatus } from "../instance/status.js";
import { PARTS } from "../pipeline/roles.js";
import { POLL_OUTCOMES } from "../pipeline/source-status.js";

/**
 * What the administration API takes and gives, once for the server, its
 * OpenAPI document and its tests. What it gives are the results of
 * `InstanceOperations`: each schema here is held to the type of its result,
 * however deep, so a field added there does not compile until it is described. What
 * is described is all that goes out: the server cuts an answer down to it.
 */

type Plain = string | number | boolean | null | undefined;
type Keys<D> = D extends unknown ? keyof D : never;
type At<D, K> = D extends unknown ? (K extends keyof D ? Exclude<D[K], undefined> : never) : never;
/** The names in `T`, however deep, that `D` has none for; never where `D` has them all. */
type Lacking<T, D> = unknown extends T | D
  ? never
  : T extends Plain
    ? never
    : T extends readonly (infer E)[]
      ? Lacking<E, Extract<D, readonly unknown[]>[number]>
      : {
          [K in keyof T & string]: K extends Keys<D>
            ? Lacking<Exclude<T[K], undefined>, At<D, K>>
            : K;
        }[keyof T & string];
/** The schema where it describes every field of `T` and no other; else what is missing on either side. */
type Describing<T, S extends z.ZodType> =
  T extends z.input<S>
    ? [Lacking<T, z.input<S>>, Lacking<z.input<S>, T>] extends [never, never]
      ? S
      : { undescribed: Lacking<T, z.input<S>>; unknown: Lacking<z.input<S>, T> }
    : never;
const describes =
  <T>() =>
  <S extends z.ZodType>(schema: S & Describing<T, S>): S =>
    schema as S;

/** Anything that JSON can hold, where what it is depends on what it is about. */
const jsonValue = z.unknown();
const count = z.int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const requestName = z.string().regex(/^[\w-]{16,63}$/);
const instant = z.iso.datetime();
const revision = z.int().nonnegative();
const feedId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const roleSchema = z.enum(INGEST_ROLES);
const accessModeSchema = z
  .enum(["bulk", "on_demand"])
  .describe("bulk: polled on a schedule. on_demand: asked when a read needs its area");
const usesSchema = z.array(z.enum(DATA_USES)).readonly();

/** Who decides, and why. The API records `api:<actor>`. */
const whoFields = {
  actor: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/\S/)
    .describe("Who decides, as the caller authenticated them; recorded as api:<actor>"),
  reason: z.string().trim().min(1).max(1_000).regex(/\S/).describe("Why, for the record"),
  request: requestName
    .optional()
    .describe(
      "A unique name for one attempt. After losing a reply, look up GET /attempts/{key}. Retry only with the same name, actor, operation and inputs, including any uploaded bytes.",
    ),
};
export const whoSchema = z.strictObject(whoFields);

const blockerSchema = z
  .object({
    code: z.enum([
      "no_release",
      "withdrawn",
      "not_offered",
      "older_release",
      "trust_expired",
      "no_importer",
      "slot_mismatch",
      "state_unreadable",
      "no_way_back",
      "unknown_feed",
      "catalogue",
      "setting",
      "requalify",
      "code_approval",
      "credential_host",
      "over_capacity",
      "uncertain_cost",
      "preflight",
      "undecided",
    ]),
    feed: z.string().optional(),
    message: z.string(),
    remedy: z.string(),
  })
  .meta({ id: "Blocker" });
const releaseSummary = z.object({
  digest,
  sequence: z.int(),
  origin: z.enum(["image", "publisher"]),
  publisher: z.string().optional(),
});
const releasePreviewSchema = z
  .object({
    from: releaseSummary.optional(),
    to: releaseSummary,
    kind: z.enum(["data", "code", "both", "same"]),
    code: z
      .array(z.object({ family: z.string(), digest, platform: z.string().optional() }))
      .describe("Importers from outside the image: an apply has to name the publisher and each"),
    families: z.array(z.string()),
    retired: z.array(
      z.object({ id: z.string(), reason: z.string(), replacement: z.string().optional() }),
    ),
    trust: z.object({ offered: z.boolean(), currentUntil: instant.optional() }).optional(),
  })
  .meta({ id: "ReleasePreview" });
const feedActionSchema = z.enum([
  "approve",
  "end",
  "wait",
  "pause",
  "resume",
  "assign",
  "reschedule",
  "replace",
  "select",
]);
const restrictionSchema = z.object({
  id: z.string(),
  why: z.enum(["terms", "deselected", ...FEED_BLOCKS]),
  what: z.string(),
});
const ids = z.array(z.string());
const heldSchema = z.object({
  uses: usesSchema,
  shareAlike: z.boolean(),
  reason: z.enum(["declared", "terms", "evidence", "operator", "restored"]),
  since: instant.optional().describe("When the current restriction took effect"),
});
const materialSchema = z
  .object({
    features: count,
    situations: count,
    offers: count,
    readings: count,
    rawFiles: count,
    fused: count,
  })
  .meta({ id: "RetainedMaterial" });
const allowedSchema = z
  .object({
    read: count.describe("Operator reads"),
    share: count.describe("Public reads"),
    copy: count.describe("Copies for archives and federation, excluding on-demand answers"),
  })
  .meta({ id: "RetainedOutputs" });
const retainedSchema = z
  .object({
    kept: materialSchema,
    before: allowedSchema,
    after: allowedSchema,
  })
  .meta({
    id: "RetainedImpact",
    description:
      "Stored records and latest readings permitted by source policy before and after approval. Excludes tombstones, raw files and fused outputs from those totals. Record rights, validity and peer grants still apply. Delivery is unknown.",
  });

/**
 * What the record of a decision holds beside who, why and when, whichever kind it is:
 * each field is there for the actions it says something about. A definition of
 * one's own is named and not repeated.
 */
const reviewSchema = z.object({
  change: changeSchema
    .extend({
      local: z
        .record(z.string(), z.object({ domain: z.string(), region: z.string() }).nullable())
        .optional(),
    })
    .strip()
    .optional(),
  release: releasePreviewSchema.optional(),
  feeds: z
    .array(
      z.object({
        id: z.string(),
        actions: z.array(feedActionSchema),
        role: roleSchema,
        review: z.string().optional(),
        held: heldSchema.optional(),
        retained: retainedSchema.optional(),
      }),
    )
    .optional(),
  ids: ids.optional().describe("The sources a denial named"),
  uses: z.array(z.string()).optional(),
  account: z.string().optional(),
  access: z.enum(["same", "changed"]).optional(),
  fields: z.array(z.string()).optional().describe("The names of the credentials entered"),
  withdrawn: z.array(z.object({ digest, reason: z.string() })).optional(),
  noLongerOffered: z.array(z.int()).optional(),
  records: count.optional().describe("How many records were erased"),
  previousStopped: z.boolean().optional(),
  restrictionsCurrent: z.boolean().optional(),
  origin: z.enum(RECOVERY_ORIGINS).optional(),
  backup: z.string().optional(),
  takenAt: z.string().optional(),
  digest: z.string().optional().describe("Of a setup export"),
  exportedAt: z.string().optional(),
  sealed: z.boolean().optional(),
});
export const intakeSchema = describes<Intake>()(
  z.object({
    request: whoFields.request,
    decision: z
      .object({ id: z.int(), revision })
      .optional()
      .describe("Withdrawal in force, independently of staging"),
    stagingFailure: z
      .enum(["invalid_content", "storage", "unknown"])
      .optional()
      .describe("Staging failed or its outcome is unknown. The withdrawal stands."),
    publisher: z.string(),
    currentUntil: instant,
    offered: z.array(z.object({ sequence: z.int(), digest })),
    release: z
      .object({ sequence: z.int(), digest })
      .optional()
      .describe("Held here now and not installed: preview it by its digest"),
    unsupported: z.string().optional(),
    withdrawn: z.array(digest),
    blocked: z.array(z.string()),
  }),
).meta({ id: "Intake" });

const resultSchema = z.object({
  intake: intakeSchema.optional(),
  blockers: z
    .array(blockerSchema)
    .optional()
    .describe("Why the rest of it, or all, is not in force"),
  restricted: z.array(restrictionSchema).optional(),
  waiting: z.array(roleSchema).optional().describe("The roles without a process to try it"),
  code: z.object({ publisher: z.string(), digests: z.array(digest) }).optional(),
  uncertainCost: z
    .array(z.string())
    .optional()
    .describe("The uncertain costs the operator accepted"),
  credentialHosts: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe("The hosts the operator accepted for the credentials of an account"),
  unchanged: z.literal(true).optional(),
  denied: ids.optional(),
  blocked: ids.optional(),
  ended: ids.optional().describe("The feeds whose approval ended with it"),
  stopped: ids.optional().describe("The feeds whose work ended with it"),
  feeds: ids.optional().describe("The feeds that go on"),
  version: z.int().optional().describe("The version of the account it left"),
  bytes: count.optional(),
  counts: z.record(z.string(), count).optional(),
  resealed: z.boolean().optional(),
  unreadable: z
    .string()
    .optional()
    .describe("Why the installed release still cannot be read after a repair, and what to do"),
  accounts: ids.optional().describe("The accounts whose entered credentials were given up"),
  logins: ids.optional().describe("The accounts whose login was given up"),
  closedAttempts: count.optional(),
});

/** A decision as the API gives it: of what was reviewed and came of it, what is described here. */
export type ShownDecision = Omit<Decision, "review" | "result"> & {
  review: z.input<typeof reviewSchema>;
  result: z.input<typeof resultSchema>;
};
/** The record of a decision, which the server cuts down like every answer. */
export const shownDecision = (decision: Decision): ShownDecision => decision as ShownDecision;

export const decisionSchema = describes<ShownDecision>()(
  z.object({
    id: z.int(),
    at: instant,
    actor: z.string(),
    reason: z.string(),
    action: z.string().describe("update, rollback, pin, configure, deny, repair, credentials, …"),
    baseRevision: revision.describe("The revision it was made against"),
    revision: revision.optional().describe("The revision it is in force from"),
    preview: digest.optional().describe("The digest of the preview it applied"),
    request: requestName.optional().describe("The name its caller gave the attempt"),
    outcome: z
      .enum(DECISION_OUTCOMES)
      .describe(
        "committed: in force. restricted: only what it takes away is. refused: nothing changed; result.blockers says why",
      ),
    review: reviewSchema.describe("What was decided on; no value of a credential"),
    result: resultSchema.describe("What came of it"),
  }),
).meta({ id: "Decision" });

export const attemptSchema = z
  .object({
    state: z
      .enum(["decided", "running", "claimed", "none"])
      .describe(
        "decided: the recorded decision. running: local work or an unsettled activation. Any restriction shown is in force. If the owner stopped, settle the activation on the host. claimed: the name is reserved without a visible decision. Another listener may still be working. Do not retry. Check the original process, decisions and effects. none: no decision, claim or local work is visible for this key. A delayed request can still arrive.",
      ),
    decision: decisionSchema.optional(),
  })
  .meta({ id: "Attempt" });

const gapSchema = z
  .object({
    reason: z.enum([
      "missing",
      "deployment",
      "conflict",
      "revoked",
      "unreadable",
      "repurposed",
      "login",
    ]),
    names: z.array(z.string()),
    message: z.string(),
  })
  .meta({ id: "CredentialGap" });
const stateSchema = z.enum([
  "approved",
  ...FEED_BLOCKS,
  "review_required",
  "not_selected",
  "disabled",
  "unavailable",
  "unknown",
]);
const descriptionSchema = z
  .record(z.string(), z.any())
  .describe("What a review covers: terms, destinations, requests, credentials by name");
const changesSchema = z.array(
  z.object({ field: z.string(), was: jsonValue.optional(), now: jsonValue.optional() }),
);

const basisSchema = z
  .enum(["declared", "measured", "unknown"])
  .describe("declared by the catalogue, measured by this instance, or known to nobody here");
const amountSchema = z
  .object({
    low: z.number(),
    expected: z.number().optional(),
    high: z
      .number()
      .optional()
      .describe("Absent where it is at least `low` and nobody can say more"),
    basis: basisSchema,
  })
  .describe("A range");
const totalSchema = z.object({
  low: z.number(),
  high: z.number().optional(),
  parts: z.partialRecord(basisSchema, count).describe("How many of the feeds each basis has"),
});
const costFields = <S extends z.ZodType>(one: S) => ({
  requestsPerDay: one,
  downloadPerDay: one,
  databaseWritesPerDay: one,
  deviceWritesPerDay: one,
  storedBytes: one,
  cpuMsPerDay: one,
  peakMemoryBytes: one,
  peerEgressPerDay: one,
});
const laneSchema = z.enum(["small", "large", "stream"]);
const capacityPreviewSchema = describes<CapacityPreview>()(
  z.object({
    feeds: z.array(
      z.object({
        id: z.string(),
        polls: count.describe("The polls here it was measured by"),
        budget: z
          .object({ perMinute: z.number().optional(), perDay: z.number().optional() })
          .optional(),
        acquires: z.object({
          what: z.enum(["source", "cell"]),
          coverage: z.array(z.string()),
          area: z.enum(["inside", "beyond", "unknown"]).optional(),
          insideArea: z.number().optional(),
        }),
        lane: laneSchema,
        large: z
          .boolean()
          .describe("Its answers are large, or each poll writes the readings of a whole network"),
        ageSec: amountSchema,
        expands: z.boolean(),
        qualification: z
          .enum(QUALIFICATION_STATES)
          .optional()
          .describe(
            "The trial that measures a high-volume feed. required: its next poll is one. failed: the last one ended without a measurement and the next begins by itself. over_limit: it was measured, does not fit `overLimit` and polls no more until something changes",
          ),
        retry: z
          .object({ failures: count, after: instant.optional() })
          .optional()
          .describe("The trials in a row without a measurement, and when the next may begin"),
        overLimit: z
          .object({
            limit: z.enum(STOPPING_LIMITS),
            allowed: z.number(),
            needs: z.number().optional().describe("Absent where the limit cannot be checked"),
            own: z.number().optional().describe("What of it the feed takes"),
          })
          .optional(),
        cpuMs: amountSchema,
        bytesPerOutput: amountSchema,
        recoveryBytes: amountSchema,
        recoverySec: amountSchema,
        historyDays: z.number().optional(),
        ...costFields(amountSchema),
      }),
    ),
    totals: z.object(costFields(totalSchema)),
    memory: z.array(z.object({ lane: laneSchema, feeds: count, bytes: z.number() })),
    databaseBytes: z.number(),
    headroom: z.object({
      reservedBytes: z.number(),
      stageBytes: z.number(),
      walBytes: z.number(),
      maintenanceBytes: z.number(),
      growthBytes: z.number(),
      requiredBytes: z.number(),
      rollupLagSec: z.number().optional(),
    }),
    limits: capacitySchema,
    warnings: z.array(
      z.object({
        code: z
          .enum(["may_exceed", "unknown", "over_budget", "beyond_area", "no_limit", "stopped"])
          .describe(
            "may_exceed: the most it can come to is past `limit`. unknown: part of it is unknown. over_budget: `feed` may ask more than its publisher allows. beyond_area: `feed` is fetched whole, however small the area. no_limit: `limit` is not declared. stopped: `feed` was measured, does not fit `limit` and polls no more until it does",
          ),
        limit: z
          .enum([
            "downloadPerDay",
            "databaseWritesPerDay",
            "deviceWritesPerDay",
            "databaseBytes",
            "cpuMsPerDay",
            "peakMemoryBytes",
            "peerEgressPerDay",
          ])
          .optional(),
        feed: z.string().optional(),
        message: z.string(),
      }),
    ),
    uncertain: z
      .array(z.string())
      .describe("Costs that require explicit acceptance with uncertainCost before applying"),
  }),
).meta({ id: "CapacityPreview" });
export const costsSchema = z
  .object({
    capacity: capacityPreviewSchema.nullable().describe("Null while no feed is approved"),
  })
  .meta({ id: "Costs" });

export const previewSchema = describes<Preview>()(
  z.object({
    revision,
    digest: digest.describe("Identifies everything decided on here; an apply names it"),
    change: changeSchema,
    unchanged: z
      .boolean()
      .describe("Whether applying it would leave everything as it is, and so record nothing"),
    differences: z
      .array(
        z.object({
          part: z
            .enum(["release", "limit", "feed", "definition"])
            .describe(
              "release: which one is installed, the one before it, and whether images leave it alone. limit: what the instance may take up. feed: its selection and settings. definition: a feed of the instance's own",
            ),
          feed: z.string().optional(),
          setting: z
            .string()
            .optional()
            .describe("As selected, cadence.data or databaseBytes; none for a whole definition"),
          was: jsonValue.optional().describe("Absent where nothing was set"),
          now: jsonValue.optional().describe("Absent where nothing is set any more"),
        }),
      )
      .describe("Everything the configuration holds otherwise afterwards; nothing else of it does"),
    release: releasePreviewSchema.optional(),
    feeds: z.array(
      z.object({
        id: z.string(),
        actions: z.array(feedActionSchema),
        state: stateSchema,
        role: roleSchema,
        review: z.string().optional(),
        description: descriptionSchema.optional(),
        changes: changesSchema.optional(),
        held: heldSchema.optional(),
        retained: retainedSchema.optional(),
        sends: z
          .array(
            z.object({
              account: z.string(),
              hosts: z.array(z.string()),
              elsewhere: z
                .array(z.string())
                .optional()
                .describe(
                  "Hosts that neither the release nor an approval in force takes this account to. Approving the feed needs each of them in credentialHosts",
                ),
            }),
          )
          .optional()
          .describe("Whose credentials go along with the feed's requests, and where"),
        credentials: gapSchema.optional(),
        interval: z
          .object({
            was: z.number().optional(),
            now: z.number(),
            gapSec: z.number().optional().describe("Seconds beyond the configured health window"),
          })
          .optional(),
        coverage: z
          .array(
            z.object({
              part: z.enum(PARTS),
              endpoint: z.string().describe("The endpoint that is asked last for the part"),
              until: z
                .string()
                .optional()
                .describe("When what is stored of the part lapses, unless it is renewed"),
              expired: z.boolean().optional(),
              requestFrom: z
                .string()
                .optional()
                .describe(
                  "Earliest request the interval allows after the change. Absent, the endpoint is due with the next poll, or the feed is not polled",
                ),
              gapSec: z.number().optional().describe("Possible gap in seconds before that request"),
            }),
          )
          .optional()
          .describe(
            "Until when what is stored of the feed stands, and when each part can be renewed. Absent while nothing is stored",
          ),
        waits: z
          .array(z.object({ endpoint: z.string(), requestFrom: z.string() }))
          .optional()
          .describe(
            "Inputs the process that takes the feed over has to wait for, unless it still has them",
          ),
        outputs: z
          .object({
            kept: z.array(z.string()),
            adds: z.array(z.string()),
            removes: z.array(z.string()),
            ends: z.array(z.string()),
            peers: z.array(
              z.object({
                audience: z.string(),
                gains: z.array(z.string()),
                loses: z.array(z.string()),
              }),
            ),
            stored: z.object({ readings: count, situations: count }).optional(),
          })
          .optional()
          .describe("What is kept of the feed: removals leave the API, history, exports and peers"),
        unused: z
          .string()
          .optional()
          .describe("Why it is not asked although approved: what is selected of it serves nothing"),
        state_version: z
          .object({ kept: z.int(), reads: z.array(z.int()), writes: z.int() })
          .optional(),
      }),
    ),
    restricts: z
      .array(restrictionSchema)
      .describe("Taken away first, and kept so even where the rest fails"),
    blockers: z.array(blockerSchema),
    preflight: z.object({ primary: z.array(z.string()), heavy: z.array(z.string()) }),
    pin: z.boolean().optional(),
    capacity: capacityPreviewSchema.optional(),
  }),
).meta({ id: "ChangePreview" });

const problemSchema = z.object({
  code: z
    .enum(["version", "slot", "importer"])
    .describe(
      "version: this service reads the feed otherwise than it is committed. slot: the installed release was built against another description of its format. importer: what reads it does not run there",
    ),
  message: z.string(),
});
const knownRelease = z.object({
  digest,
  sequence: z.int(),
  origin: z.enum(["image", "publisher"]).optional(),
  publisher: z.string().optional(),
});
/** The status as the API gives it. */
export type ShownStatus = Omit<InstanceStatus, "decisions"> & { decisions: ShownDecision[] };
export const statusSchema = describes<ShownStatus>()(
  z.object({
    instance: z.string(),
    revision,
    restricted: revision.describe(
      "The revision that took a use of data away last. Whoever keeps answers drops them when it moves",
    ),
    release: knownRelease
      .extend({ pinned: z.boolean(), packages: z.record(z.string(), digest).optional() })
      .optional(),
    unreadable: z.string().optional(),
    previous: knownRelease.optional(),
    staged: knownRelease.optional(),
    image: knownRelease.optional(),
    trust: z
      .object({
        current: z.boolean(),
        currentUntil: instant,
        offered: z.array(z.object({ sequence: z.int(), digest })),
      })
      .optional(),
    withdrawn: z.array(z.object({ digest, reason: z.string() })),
    roles: z.array(
      z.object({
        role: roleSchema,
        live: z.boolean(),
        adoptedRevision: revision,
        current: z.boolean(),
        release: digest.optional(),
        problems: z.record(z.string(), problemSchema),
        halted: z.string().optional(),
      }),
    ),
    feeds: z.array(
      z.object({
        id: z.string(),
        role: roleSchema,
        approved: z.boolean(),
        denied: z
          .literal(true)
          .optional()
          .describe("An operator denied a use of it, which ended its approval"),
        adoption: z
          .enum(FEED_ADOPTIONS)
          .describe(
            "Whether the process that should work for it does, whatever it does at this moment. taken_up: it works by what is committed now. behind: it has not followed the last change yet. refused: it cannot, see `problem` or the role's `halted`. absent: no process holds the role. none: nothing is to be done for the feed",
          ),
        accessMode: accessModeSchema
          .optional()
          .describe("on_demand: its data is as old as the last read that needed it"),
        blocked: z.enum(FEED_BLOCKS).optional(),
        unused: z
          .string()
          .optional()
          .describe("Why what is selected of it serves nothing, which is why it is not asked"),
        running: z
          .object({ since: instant, role: roleSchema, current: z.boolean() })
          .optional()
          .describe(
            "A request of it that is under way at this moment; between polls there is none",
          ),
        problem: problemSchema.optional(),
        waiting: gapSchema.optional(),
        data: z
          .object({
            lastOutcome: z.enum(POLL_OUTCOMES).optional(),
            held: z
              .object({ reason: z.enum(HOLD_REASONS), message: z.string() })
              .optional()
              .describe(
                "What a feed whose last poll was held waits for. no_limit: a database limit has to be set. no_room: storage has to be freed or its limit raised. unmeasured: the storage could not be measured. rollups: the hourly rollups are more than a day behind. budget: the selection exceeds a daily budget. allowance: one poll took more than it may. trial: the poll that measures it ended without a measurement, and the next one begins by itself. interval: an endpoint it needs may not be asked again yet, and the message names it. interrupted: the next poll begins anew.",
              ),
            confirmedAt: instant
              .optional()
              .describe("When its publisher last confirmed what is stored"),
            freshUntil: instant.optional(),
          })
          .optional()
          .describe("How its last poll ended and how current its data is; absent before the first"),
      }),
    ),
    overdue: z
      .array(z.object({ work: z.enum(HISTORY_WORK), since: instant }))
      .optional()
      .describe(
        "Work on the readings' history that was missed more than once, each with the time it was due first. hourly_summaries and daily_summaries: past speeds are not summarised, and polls stop adding to a history that falls too far behind. expired_readings: raw readings are kept beyond their day. It is tried again every few seconds while a poll is in its way, so what stays here has another cause, which the log of the primary process names. Absent while there is none",
      ),
    setup: z
      .object({ exportedAt: instant, revision, current: z.boolean() })
      .optional()
      .describe(
        "Last verified local setup file. exportedAt starts the replay window. current compares instance revisions only. Reconcile trust, blocks and erasures separately.",
      ),
    recovery: z
      .object({
        state: z.enum(["held", "rebuilding", "complete"]),
        origin: z
          .enum(RECOVERY_ORIGINS)
          .describe("setup: an export of what was decided. database: a backup with its data"),
        holds: z
          .array(z.enum(["release", "previous_stopped", "restrictions_current"]))
          .describe(
            "What a held instance waits for. release: one this service can run. previous_stopped: its operator's word that nothing of the earlier installation runs. restrictions_current: their word that every later denial, revocation, erasure and block is in. They give it on the host",
          ),
        needs: z
          .object({
            logins: z.array(z.string()),
            credentials: z.array(z.string()),
            settings: z.array(z.object({ name: z.string(), was: z.string() })),
            peers: z.array(z.string()),
            issuerKeys: count,
          })
          .optional()
          .describe(
            "What the lost installation had and no export carries, as far as it is missing",
          ),
        exportedAt: instant.describe("Of when what it was restored from is"),
        exportedRevision: revision,
        restoredAt: instant,
        resumedAt: instant.optional(),
        products: z.array(
          z.object({
            product: z.string(),
            state: z.enum(["current", "rebuilding", "waiting"]),
            current: z.array(z.string()),
            rebuilding: z.array(z.string()),
            waiting: z.array(z.object({ id: z.string(), why: z.string() })),
          }),
        ),
        lost: z.array(z.object({ what: z.string(), until: instant.optional() })),
      })
      .optional()
      .describe("How far a restored installation is; absent for any other"),
    decisions: z.array(decisionSchema),
  }),
).meta({ id: "InstanceStatus" });

export const denialSchema = describes<Denial>()(
  z.object({ revision, denied: z.array(z.string()), unchanged: z.array(z.string()) }),
).meta({ id: "Denial" });

const feedFields = {
  id: z.string(),
  name: z.string(),
  domain: z.string(),
  product: z.string(),
  operator: z.string(),
  country: z.string().optional(),
  state: stateSchema,
  selected: z.boolean(),
  version: z
    .string()
    .describe("Moves on whenever its approval is given or ended, or its work stopped"),
  role: roleSchema,
  blocked: z.enum(FEED_BLOCKS).optional(),
  disabled: z.string().optional(),
  own: z.boolean(),
  cadenceSec: z.number(),
  accessMode: accessModeSchema,
  accounts: z.array(z.string()),
  credentials: gapSchema.optional(),
  review: z.string().optional(),
  held: heldSchema.optional(),
};
export const feedViewSchema = describes<FeedView>()(z.object(feedFields)).meta({ id: "FeedView" });
export const feedDetailSchema = describes<FeedDetail>()(
  z.object({
    ...feedFields,
    description: descriptionSchema.optional(),
    changes: changesSchema.optional(),
    choices: z
      .object({
        outputs: z
          .array(z.object({ name: z.string(), title: z.string(), needs: z.array(z.string()) }))
          .describe("The parts that can be left out; each is nothing without one of its `needs`"),
        endpoints: z.array(z.object({ role: z.string(), minCadenceSec: z.number() })),
        maxPerMinute: z.number().optional(),
        keepsRaw: z.boolean(),
      })
      .optional()
      .describe("The bounds of its settings, as its publisher and its importer have them"),
    settings: z
      .object({
        role: roleSchema,
        paused: z.boolean(),
        cadence: z.record(z.string(), z.number()).readonly(),
        options: feedOptionsSchema,
      })
      .optional()
      .describe("What is set for it now; absent for a feed that is not selected"),
    kept: materialSchema.optional(),
  }),
).meta({ id: "FeedDetail" });

export const accountStandingSchema = describes<AccountStanding>()(
  z.object({
    account: z.string(),
    fields: z.array(
      z.object({
        field: z.string(),
        name: z.string(),
        title: z.string(),
        description: z.string().optional(),
        setup: credentialSetupSchema.optional().describe("How the provider gives it out"),
        purpose: z.enum(CREDENTIAL_PURPOSES),
        optional: z.boolean(),
        held: z.boolean(),
        variable: z.string().optional(),
      }),
    ),
    authority: z.enum(["entered", "deployment", "both", "none"]),
    accessRequired: z
      .boolean()
      .describe(
        "Replacing credentials requires a decision on whether the account and permissions remain the same",
      ),
    version: count.describe(
      "Advances with every replacement and revocation of what was entered here; 0 before the first",
    ),
    identity: count.describe("Advances when another account takes this one's place"),
    updatedAt: instant.optional(),
    revokedAt: instant.optional(),
    login: z
      .object({
        state: z.enum(["none", "valid", "refused"]),
        refreshedAt: instant.optional(),
        accessExpiresAt: instant.optional(),
        error: z.string().optional(),
      })
      .optional(),
    feeds: z.array(z.string()).describe("The feeds of the catalogue that go by it"),
    selected: z.array(z.string()),
    approved: z
      .array(z.string())
      .describe("The feeds whose work ends when it is revoked or becomes another account"),
    waiting: z.array(z.object({ id: z.string(), gap: gapSchema })),
  }),
).meta({ id: "Account" });

export const loginStartSchema = describes<LoginStart>()(
  z.object({
    account: z.string(),
    url: z.url().describe("Where the operator logs in"),
    login: z
      .string()
      .describe("Handed back with the provider's answer; sealed, and of no use without it"),
    expiresAt: instant,
  }),
).meta({ id: "LoginStart" });

const ONE_CHANGE = "give either a change or a configuration";

/** A change, or a whole configuration file the instance is to become: exactly one, with what else a request says. */
function changeRequest<S extends z.ZodRawShape>(more: S) {
  const retained = retainedIdsSchema
    .optional()
    .describe(
      "One exact feed ID whose approval also covers stored material. Omit when the change already marks a feed for retained use.",
    );
  return z.union(
    [
      z.strictObject({
        change: changeSchema.describe("Touches only what it names"),
        retained,
        ...more,
      }),
      z.strictObject({
        configuration: configurationFileSchema.describe(
          "What an export wrote: feeds, limits and definitions it does not name are taken out",
        ),
        retained,
        ...more,
      }),
    ],
    {
      error: ({ input }) => {
        const { change, configuration } = (input ?? {}) as Record<string, unknown>;
        return (change === undefined) === (configuration === undefined) ? ONE_CHANGE : undefined;
      },
    },
  );
}

// Reject mixed encodings even on a retry answered from the decision log.
const oneMarker = ({ change, retained }: { change?: Change; retained?: string[] | undefined }) =>
  !change || !retained || !retainedFeed(change);
const ONE_MARKER = "name one feed for retained use, once";
export const previewRequest = changeRequest({}).refine(oneMarker, ONE_MARKER);
export const applyRequest = changeRequest({
  expected: z.strictObject({ revision, digest }).describe("The preview's revision and digest"),
  code: z
    .strictObject({ publisher: z.string().max(200), digests: z.array(digest).max(1_000) })
    .optional()
    .describe("Accepts the importers the preview lists under release.code"),
  uncertainCost: z
    .literal(true)
    .optional()
    .describe("Accepts the uncertain costs listed in the preview and records that choice"),
  credentialHosts: z
    .record(
      // By its form alone: a client generator takes no other rule for a name.
      z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      z.array(z.string().min(1).max(300)).min(1).max(100),
    )
    .optional()
    .describe(
      "Accepts, by account, the hosts the preview lists under sends.elsewhere. Each of them receives the account's credentials",
    ),
  ...whoFields,
}).refine(oneMarker, ONE_MARKER);
export const feedsRequest = z.strictObject({
  ids: z.array(feedId).min(1).max(1_000),
  ...whoFields,
});
export const resumeRequest = z.strictObject({
  feeds: z
    .array(
      z.strictObject({
        id: feedId,
        version: z
          .string()
          .regex(/^\d+\.\d+$/)
          .describe("The feed's `version` when whoever decides saw it"),
      }),
    )
    .min(1)
    .max(1_000),
  ...whoFields,
});
export const denyRequest = z.strictObject({
  ids: z.array(feedId).min(1).max(1_000),
  uses: z
    .array(z.enum(DATA_USES))
    .min(1)
    .optional()
    .describe("Left out: every use but keeping raw files"),
  ...whoFields,
});
/** An account is decided about as it was seen: on the API that is always somebody's other request. */
const accountRequest = {
  seen: credentialsChangeSchema.shape.seen
    .unwrap()
    .describe("The account's `version` and `identity` when whoever decides saw it"),
  ...whoFields,
};
export const credentialsRequest = credentialsChangeSchema
  .omit({ account: true })
  .extend(accountRequest);
export const loginAnswerRequest = loginAnswerSchema.omit({ account: true }).extend(accountRequest);
export const grantImportRequest = grantImportSchema.omit({ account: true }).extend(accountRequest);

export const accountParams = z.strictObject({ account: accountSchema });
export const feedParams = z.strictObject({ id: feedId });
export const previewParams = z.strictObject({ preview: digest });
export const attemptParams = z.strictObject({
  key: z
    .string()
    .regex(/^(?:[\w-]{16,63}|[0-9a-f]{64})$/)
    .describe("The `request` the attempt was made under, or the digest of the preview it applied"),
});
export const presetParams = z.strictObject({ kind: z.enum(PRESET_NAMES) });
export const presetQuery = z.strictObject({
  area: z
    .string()
    .transform((text) => text.split(",").map(Number))
    .pipe(capacitySchema.shape.area.unwrap())
    .optional()
    .describe("west,south,east,north of what the instance is for"),
});
export const decisionsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(20),
});

/** What every refusal of the API answers with. */
export const errorSchema = z.object({
  error: z.string().describe("What kind of refusal, for a program"),
  message: z.string().describe("Why, for a person; it repeats no value of the request"),
});
