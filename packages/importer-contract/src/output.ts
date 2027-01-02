import { z } from "zod";
import { instantSchema, sha256Schema } from "./facts.js";

const count = z.int().nonnegative();

/**
 * Why a source record produced nothing.
 *
 * - `no_geometry`: no usable coordinates (an Alert-C/TMC-only location, a null geometry).
 * - `unknown_type`: a record type, event type or class the format does not map.
 * - `malformed`: the record breaks the format's own rules (a missing required
 *   field, an unparseable value in a field the record cannot do without).
 * - `unsupported_version`: a document or record in a version of the format the
 *   parser does not read.
 * - `unlicensed`: an aggregator's record whose own source names no licence the
 *   registry knows, or one that bars passing it on or using it commercially, or
 *   is missing from the aggregator's list of sources.
 *   The output names these sources (`unlicensed`).
 */
export const RECORD_SKIP_REASONS = [
  "no_geometry",
  "unknown_type",
  "malformed",
  "unsupported_version",
  "unlicensed",
] as const;

/**
 * Why a value of a record that was kept went unread: `unknown_value` is an
 * enumerated value the format does not map, which the record is published
 * without.
 */
export const VALUE_SKIP_REASONS = ["unknown_value"] as const;

export type RecordSkipReason = (typeof RECORD_SKIP_REASONS)[number];
export type SkipReason = RecordSkipReason | (typeof VALUE_SKIP_REASONS)[number];

/** One invocation's skips by reason; a reason with nothing skipped is absent. */
export const skipCountsSchema = z.partialRecord(
  z.enum([...RECORD_SKIP_REASONS, ...VALUE_SKIP_REASONS]),
  z.int().positive(),
);

export type SkipCounts = z.infer<typeof skipCountsSchema>;

/**
 * How a complete-snapshot source accounted for every input record of one poll.
 * Counts are of source records; a record served by two partitions counts once.
 */
export const snapshotAccountingSchema = z.strictObject({
  inputCount: count,
  uniqueCount: count,
  duplicates: count,
  accepted: count,
  terminal: count,
  /** Records still published whose place could not be read this poll ({@link unreadEntriesSchema} names them). */
  unlocatable: count,
  /** Per drafted situation id, how many accepted records it folds. */
  situationRecords: z.record(z.string(), count),
});

export type SnapshotAccounting = z.infer<typeof snapshotAccountingSchema>;

/**
 * What a complete-snapshot feed's payload says about itself: whether the feed
 * declares a snapshot contract, and how many records it holds.
 */
export const snapshotInspectionSchema = z.strictObject({
  complete: z.boolean(),
  inputRecords: count.optional(),
  /**
   * Records it holds more than once while it counts them all: whether the
   * publisher counts one twice or gave it in place of another nobody can tell.
   */
  repeated: z.int().positive().optional(),
});

export type SnapshotInspection = z.infer<typeof snapshotInspectionSchema>;

/** A source of an aggregator whose records are left out as `unlicensed`, and the licence text it states. */
export const unlicensedSourceSchema = z.strictObject({
  source: z.string().min(1).max(256),
  license: z.string().min(1).max(512).optional(),
});

export type UnlicensedSource = z.infer<typeof unlicensedSourceSchema>;

/**
 * The entries of its publisher's list that a decode could not read. They are listed all the
 * same, so nothing that is stored of them has ended.
 */
export const unreadEntriesSchema = z.strictObject({
  /** How many there are. */
  entries: z.int().positive(),
  /** The ids the records are stored under whose entries these are, as far as an entry says so. */
  ids: z.array(z.string()),
  /** How many of them do not say which record they are of: it may be any the answer lacks. */
  unnamed: count,
  /**
   * The source's own ids of unread records that may be one part of a situation among
   * others. The ids of the effects stored of such a part begin with it. Of a record that
   * gives no id it is that of its situation, any part of which it may be.
   */
  parts: z.array(z.string()),
  /**
   * The ids of records the answer itself says have ended, which none of `ids` is and no
   * unnamed entry. What is stored under one followed by `#` and a number has ended with it.
   */
  settled: z.array(z.string()),
  /**
   * Until when a record stands that is kept for one of these entries, where the format
   * gives its records a time after each answer that lists them.
   */
  expiresAt: instantSchema.optional(),
});

export type UnreadEntries = z.infer<typeof unreadEntriesSchema>;

/**
 * What a decode states besides its records. Each fact is evidence the host
 * weighs under its own policy: none withdraws or publishes anything by itself,
 * and one left out grants nothing.
 */
export const outputFactsSchema = z.strictObject({
  /**
   * What the answer is of the publication its source was qualified for:
   *
   * - `unqualified`: not the one, so the last good publication stays.
   * - `reviewed`: the very one an operator reviewed. Shrink guards still apply.
   * - `census`: one that proves itself to be everything there is, an answer of
   *   nothing included. It needs every role of the poll.
   */
  qualification: z.enum(["unqualified", "reviewed", "census"]).optional(),
  /**
   * The publisher's own clocks, as it writes them: of the whole answer, and of
   * each item it holds. The host refuses an answer older than one it accepted
   * and an item that changed while its clock stood still.
   */
  clocks: z
    .strictObject({
      published: z.string(),
      items: z.array(
        z.strictObject({
          id: z.string(),
          sent: z.string(),
          content: z.string(),
          expiry: z.string(),
        }),
      ),
    })
    .optional(),
  /**
   * What the answer holds whole, class by class, for the host to weigh under the
   * format's absence policy.
   */
  publication: z
    .strictObject({
      featuresComplete: z.boolean(),
      offersComplete: z.boolean(),
      statesComplete: z.boolean(),
      sourcePublishedAt: instantSchema.optional(),
      /**
       * For a source with several publishers, a missing site outside these
       * prefixes, or one of `unlicensed`, expires `graceSec` after the first poll
       * that lacked it. Its offers share that deadline. A site the poll does
       * report still determines which offers belong to it, even if another
       * row made its publisher's list incomplete. Omit for a complete source.
       */
      stated: z
        .strictObject({
          idPrefixes: z.array(z.string()),
          unlicensed: z.array(z.string()),
          graceSec: z.number().nonnegative(),
        })
        .optional(),
    })
    .optional(),
  /** Whether the features are all there are; what silence means the absence policy says. */
  featuresComplete: z.boolean().optional(),
  /** Generation of a dated situation snapshot. Older answers may not reverse a withdrawal. */
  situationsPublishedAt: instantSchema.optional(),
  /** Whether the situations are all there are; what silence means the absence policy says. */
  situationsComplete: z.boolean().optional(),
  /**
   * The offers' role had no payload, and the components' `tariffRefs` are all
   * the offers the source names for them, held here or not: none on a
   * component means it names none. The publication keeps the references to
   * stored offers that still stand and drops the others. Unset, a component
   * without references says nothing of its offers.
   */
  offersNamedOnly: z.literal(true).optional(),
  /** A complete-snapshot source's record accounting. */
  records: snapshotAccountingSchema.optional(),
  /**
   * The stations and channels the source's metadata covers at the poll: what
   * else is stored and still shown has lost its place or its terms. `credited`
   * marks a station whose readings need a credit of their own, so one stored
   * without it stands only where this answer states it again.
   */
  covered: z
    .array(
      z.strictObject({
        recordId: z.string(),
        components: z.array(z.string()),
        from: z.iso.date(),
        /** The last day covered. */
        until: z.iso.date(),
        credited: z.literal(true).optional(),
      }),
    )
    .optional(),
  /**
   * The publisher's ids of records it has explicitly ended or taken back. The
   * host ends them only where an answer of this very poll names them: an id the
   * state has ended was ended when the state was accepted. Of situations a plan
   * acquired alone; any other decode says what ended by what it holds whole.
   */
  ended: z.array(z.string().min(1).max(256)).max(65_536).optional(),
  /**
   * What was left out as `unlicensed`. Set by every decode that read its
   * sources' licences, and empty where it left nothing out.
   */
  unlicensed: z
    .strictObject({
      sources: z.array(unlicensedSourceSchema).max(256),
      /**
       * The ids their sites are stored under. What is stored of a site's live
       * state ends with this poll: the answer holds it, so its absence from the
       * output is no gap in the answer.
       */
      sites: z.array(z.string()),
    })
    .optional(),
  /** What it lists and nobody could read, absent where it read every entry. */
  unread: unreadEntriesSchema.optional(),
  /** Source records the decode could not use (a station with no usable position). */
  rejected: count.optional(),
  /** Of `rejected`, the status records the index does not place, where the format tells them apart. */
  unplaced: count.optional(),
  /** The publisher cut its answer at a result cap: records past it are missing. */
  truncated: z.boolean().optional(),
  /**
   * What was decided on each message of a rolling bulletin: explicit decisions,
   * never absence authority. A record is named after the digest of the message
   * it is made from, and `suppress` takes back those of the messages it names.
   */
  bulletin: z
    .strictObject({
      accepted: count,
      terminal: count,
      retained: count,
      expired: count,
      withheld: count,
      diagnostics: z.array(
        z.strictObject({
          message: sha256Schema,
          reason: z.string(),
          references: z.array(z.unknown()),
        }),
      ),
      suppress: z.array(sha256Schema),
    })
    .optional(),
  /** Reference roles whose table lacks something the payload names, such as a newer site revision. */
  referenceOutdated: z.array(z.string()).optional(),
});

export type OutputFacts = z.infer<typeof outputFactsSchema>;
