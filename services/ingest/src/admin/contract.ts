import {
  CREDENTIAL_PURPOSES,
  DECISION_OUTCOMES,
  FEED_BLOCKS,
  INGEST_ROLES,
} from "@openconditions/core/server";
import { DATA_USES } from "@openconditions/ingest-framework";
import { z } from "zod";
import type { Denial } from "../acquisition/deny.js";
import type { CapacityPreview } from "../capacity/estimate.js";
import { capacitySchema } from "../capacity/limits.js";
import {
  type AccountStanding,
  accountSchema,
  credentialsChangeSchema,
  grantImportSchema,
  type LoginStart,
  loginAnswerSchema,
} from "../instance/accounts.js";
import {
  changeSchema,
  configurationFileSchema,
  feedOptionsSchema,
} from "../instance/configuration.js";
import type { Decision } from "../instance/decisions.js";
import type { FeedDetail, FeedView } from "../instance/feeds.js";
import type { Intake } from "../instance/intake.js";
import { PRESET_NAMES } from "../instance/presets.js";
import type { Preview } from "../instance/preview.js";
import type { InstanceStatus } from "../instance/status.js";
import { POLL_OUTCOMES } from "../pipeline/source-status.js";

/**
 * What the administration API takes and gives, once for the server, its
 * OpenAPI document and its tests. What it gives are the results of
 * `InstanceOperations` as they are: each schema here is held to the type of its
 * result, so a field added there does not compile until it is described.
 */

/** The schema where it describes every field of `T` and no other; else nothing it could be. */
type Describing<T, S extends z.ZodType> =
  T extends z.input<S>
    ? Exclude<keyof T, keyof z.input<S>> | Exclude<keyof z.input<S>, keyof T> extends never
      ? S
      : never
    : never;
const describes =
  <T>() =>
  <S extends z.ZodType>(schema: S & Describing<T, S>): S =>
    schema as S;

const count = z.int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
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
    .describe("Who decides, as the caller authenticated them; recorded as api:<actor>"),
  reason: z.string().trim().min(1).max(1_000).describe("Why, for the record"),
};
export const whoSchema = z.strictObject(whoFields);

export const decisionSchema = describes<Decision>()(
  z.object({
    id: z.int(),
    at: instant,
    actor: z.string(),
    reason: z.string(),
    action: z.string().describe("update, rollback, pin, configure, deny, repair, credentials, …"),
    baseRevision: revision.describe("The revision it was made against"),
    revision: revision.optional().describe("The revision it is in force from"),
    preview: z.string().optional().describe("The digest of the preview it applied"),
    outcome: z
      .enum(DECISION_OUTCOMES)
      .describe(
        "committed: in force. restricted: only what it takes away is. refused: nothing changed; result.blockers says why",
      ),
    review: z.unknown().describe("What was decided on; no value of a credential"),
    result: z.unknown().describe("What came of it: blockers, waiting roles, ended feeds"),
  }),
);

export const intakeSchema = describes<Intake>()(
  z.object({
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
);

const gapSchema = z.object({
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
});
const heldSchema = z.object({
  uses: usesSchema,
  shareAlike: z.boolean(),
  reason: z.enum(["declared", "terms", "evidence", "operator", "restored"]),
});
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
  z.object({ field: z.string(), was: z.any().optional(), now: z.any().optional() }),
);
const blockerSchema = z.object({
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
    "over_capacity",
    "uncertain_cost",
    "preflight",
    "undecided",
  ]),
  feed: z.string().optional(),
  message: z.string(),
  remedy: z.string(),
});
const releaseSummary = z.object({
  digest,
  sequence: z.int(),
  origin: z.enum(["image", "publisher"]),
  publisher: z.string().optional(),
});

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
        recoverySec: amountSchema,
        historyDays: z.number().optional(),
        ...costFields(amountSchema),
      }),
    ),
    totals: z.object(costFields(totalSchema)),
    memory: z.array(z.object({ lane: laneSchema, feeds: count, bytes: z.number() })),
    databaseBytes: z.number(),
    limits: capacitySchema,
    warnings: z.array(
      z.object({
        code: z
          .enum(["may_exceed", "unknown", "over_budget", "beyond_area", "no_limit"])
          .describe(
            "may_exceed: the most it can come to is past `limit`. unknown: part of it is unknown. over_budget: `feed` may ask more than its publisher allows. beyond_area: `feed` is fetched whole, however small the area. no_limit: `limit` is not declared",
          ),
        limit: z
          .enum(["downloadPerDay", "databaseWritesPerDay", "deviceWritesPerDay", "databaseBytes"])
          .optional(),
        feed: z.string().optional(),
        message: z.string(),
      }),
    ),
    uncertain: z
      .array(z.string())
      .describe("What an apply goes through with only where it says uncertainCost"),
  }),
);
export const costsSchema = z.object({
  capacity: capacityPreviewSchema.nullable().describe("Null while no feed is approved"),
});

export const previewSchema = describes<Preview>()(
  z.object({
    revision,
    digest: digest.describe("Identifies everything decided on here; an apply names it"),
    change: changeSchema,
    release: z
      .object({
        from: releaseSummary.optional(),
        to: releaseSummary,
        kind: z.enum(["data", "code", "both", "same"]),
        code: z
          .array(z.object({ family: z.string(), digest, platform: z.string().optional() }))
          .describe(
            "Importers from outside the image: an apply has to name the publisher and each",
          ),
        families: z.array(z.string()),
        retired: z.array(
          z.object({ id: z.string(), reason: z.string(), replacement: z.string().optional() }),
        ),
        trust: z.object({ offered: z.boolean(), currentUntil: instant.optional() }).optional(),
      })
      .optional(),
    feeds: z.array(
      z.object({
        id: z.string(),
        actions: z.array(
          z.enum([
            "approve",
            "end",
            "wait",
            "pause",
            "resume",
            "assign",
            "reschedule",
            "replace",
            "select",
          ]),
        ),
        state: stateSchema,
        role: roleSchema,
        review: z.string().optional(),
        description: descriptionSchema.optional(),
        changes: changesSchema.optional(),
        held: heldSchema.optional(),
        credentials: gapSchema.optional(),
        interval: z
          .object({ was: z.number().optional(), now: z.number(), gapSec: z.number().optional() })
          .optional(),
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
      .array(
        z.object({
          id: z.string(),
          why: z.enum(["terms", "deselected", ...FEED_BLOCKS]),
          what: z.string(),
        }),
      )
      .describe("Taken away first, and kept so even where the rest fails"),
    blockers: z.array(blockerSchema),
    preflight: z.object({ primary: z.array(z.string()), heavy: z.array(z.string()) }),
    pin: z.boolean().optional(),
    capacity: capacityPreviewSchema.optional(),
  }),
);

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
export const statusSchema = describes<InstanceStatus>()(
  z.object({
    instance: z.string(),
    revision,
    release: knownRelease.extend({ pinned: z.boolean() }).optional(),
    unreadable: z.string().optional(),
    previous: knownRelease.optional(),
    staged: knownRelease.optional(),
    image: knownRelease,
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
        accessMode: accessModeSchema
          .optional()
          .describe("on_demand: its data is as old as the last read that needed it"),
        blocked: z.enum(FEED_BLOCKS).optional(),
        unused: z
          .string()
          .optional()
          .describe("Why what is selected of it serves nothing, which is why it is not asked"),
        running: z.object({ since: instant, role: roleSchema, current: z.boolean() }).optional(),
        problem: problemSchema.optional(),
        waiting: gapSchema.optional(),
        data: z
          .object({
            lastOutcome: z.enum(POLL_OUTCOMES).optional(),
            confirmedAt: instant
              .optional()
              .describe("When its publisher last confirmed what is stored"),
            freshUntil: instant.optional(),
          })
          .optional()
          .describe("How its last poll ended and how current its data is; absent before the first"),
      }),
    ),
    setup: z
      .object({ exportedAt: instant, revision, current: z.boolean() })
      .optional()
      .describe("The last setup export: not current once anything was decided since"),
    recovery: z
      .object({
        state: z.enum(["held", "rebuilding", "complete"]),
        exportedAt: instant,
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
      .describe("How far an installation restored from a setup export is"),
    decisions: z.array(decisionSchema),
  }),
);

export const denialSchema = describes<Denial>()(
  z.object({ revision, denied: z.array(z.string()), unchanged: z.array(z.string()) }),
);

const feedFields = {
  id: z.string(),
  name: z.string(),
  domain: z.string(),
  product: z.string(),
  operator: z.string(),
  country: z.string().optional(),
  state: stateSchema,
  selected: z.boolean(),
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
export const feedViewSchema = describes<FeedView>()(z.object(feedFields));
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
    kept: z
      .object({
        features: count,
        situations: count,
        offers: count,
        readings: count,
        rawFiles: count,
        fused: count,
        subscriptions: count,
      })
      .optional(),
  }),
);

export const accountStandingSchema = describes<AccountStanding>()(
  z.object({
    account: z.string(),
    fields: z.array(
      z.object({
        field: z.string(),
        name: z.string(),
        title: z.string(),
        description: z.string().optional(),
        setup: z.any().optional().describe("How the provider gives it out"),
        purpose: z.enum(CREDENTIAL_PURPOSES),
        optional: z.boolean(),
        held: z.boolean(),
        variable: z.string().optional(),
      }),
    ),
    authority: z.enum(["entered", "deployment", "both", "none"]),
    version: z.int().optional(),
    changes: z.int().optional(),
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
    feeds: z.array(z.string()),
    waiting: z.array(z.object({ id: z.string(), gap: gapSchema })),
  }),
);

export const loginStartSchema = describes<LoginStart>()(
  z.object({
    account: z.string(),
    url: z.url().describe("Where the operator logs in"),
    login: z
      .string()
      .describe("Handed back with the provider's answer; sealed, and of no use without it"),
    expiresAt: instant,
  }),
);

/** A change, or a whole configuration file the instance is to become; exactly one. */
const changeInput = {
  change: changeSchema.optional().describe("Touches only what it names"),
  configuration: configurationFileSchema
    .optional()
    .describe("What an export wrote: feeds it does not name are deselected"),
};
const oneChange = (given: { change?: unknown; configuration?: unknown }) =>
  (given.change === undefined) !== (given.configuration === undefined);
const ONE_CHANGE = "give either a change or a configuration";

export const previewRequest = z.strictObject(changeInput).refine(oneChange, ONE_CHANGE);
export const applyRequest = z
  .strictObject({
    ...changeInput,
    expected: z.strictObject({ revision, digest }).describe("The preview's revision and digest"),
    code: z
      .strictObject({ publisher: z.string().max(200), digests: z.array(digest).max(1_000) })
      .optional()
      .describe("Accepts the importers the preview lists under release.code"),
    uncertainCost: z
      .literal(true)
      .optional()
      .describe("Accepts what the preview lists under capacity.uncertain, which the record keeps"),
    ...whoFields,
  })
  .refine(oneChange, ONE_CHANGE);
export const feedsRequest = z.strictObject({
  ids: z.array(feedId).min(1).max(1_000),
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
export const credentialsRequest = credentialsChangeSchema.omit({ account: true }).extend(whoFields);
export const loginAnswerRequest = loginAnswerSchema.extend(whoFields);
export const grantImportRequest = grantImportSchema.omit({ account: true }).extend(whoFields);

export const accountParams = z.strictObject({ account: accountSchema });
export const feedParams = z.strictObject({ id: feedId });
export const previewParams = z.strictObject({ preview: digest });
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
