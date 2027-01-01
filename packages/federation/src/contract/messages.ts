import { RECORD_CLASSES, RECORD_ID_MAX_BYTES, TOMBSTONE_REASONS } from "@openconditions/model";
import { z } from "zod";
import { PROTOCOL_VERSION, REFUSALS, Selection, SourceId, USES } from "./selection.js";

/**
 * Every message of the pull contract. The schemas are the contract: the JSON
 * Schemas, the OpenAPI document and the types are derived from them. Each
 * message is the JSON body of a signed POST or of its signed answer, and names
 * the instance it is from and the one it is for, so a signature under a key
 * the two share never carries it to a third.
 *
 * Numbers that order things (versions, ordinals, positions) are safe
 * integers. An instant is RFC 3339 with an offset.
 */

/** Records of one class a page examines as a unit: what is resent whole when it cannot be told apart. */
export const REPAIR_UNIT_ROWS = 32;

/** Bytes the record bodies of one page may take together; it leaves room under a receiver's 1 MiB. */
export const PAGE_MAX_BODY_BYTES = 900_000;

/** The largest message either side accepts. */
export const MESSAGE_MAX_BYTES = 1_048_576;

/** Grants one request may ask for, which is all an instance holds of another, and grants one check may name. */
export const MAX_SELECTIONS = 500;
export const MAX_CHECKS = 200;

/** Bytes the selections of one instance should take together: each comes back in its grant, with the rest of its terms. */
export const SELECTIONS_MAX_BYTES = 400_000;

/** Records a request may ask for by their position. */
export const MAX_NAMED_BODIES = 200;

/** Controls one page carries at most. */
export const CONTROL_PAGE_LIMIT = 200;

/** The last ordinal of a version: a position that covers every event of it. */
export const LAST_ORDINAL = 2_147_483_647;

const InstanceId = z.string().min(1).max(253);
const GrantId = z.uuid();
const Epoch = z.uuid();
const Instant = z.iso.datetime({ offset: true });
const Count = z.int().min(0);
const Version = Count;
const RowPosition = Count;
const Class = z.enum(RECORD_CLASSES);
/** Opaque to whoever receives it: only the publisher that made it reads it. */
const Token = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[A-Za-z0-9_-]+$/);
/** The requester's own name for one walk. */
const WalkId = z.uuid();
/** A record as its schema has it; admission validates it against the registry. */
const RecordBody = z.record(z.string(), z.unknown());

/** Where an event stands in its source: the version it was published at, and its place in it. */
export const EventPosition = z.object({
  version: Version,
  ordinal: z.int().min(0).max(LAST_ORDINAL),
});
export type EventPosition = z.output<typeof EventPosition>;

const request = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({
    type: z.literal(type),
    protocol: z.literal(PROTOCOL_VERSION),
    /** The publisher asked. */
    origin: InstanceId,
    /** The instance asking. */
    audience: InstanceId,
    ...shape,
  });

const answer = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({
    type: z.literal(type),
    protocol: z.literal(PROTOCOL_VERSION),
    origin: InstanceId,
    audience: InstanceId,
    ...shape,
  });

/**
 * Which installation of the origin answers: the epoch of its journal and when that
 * began. An instance restored after a loss has a later one; the one it replaces, should it still
 * run, has the earlier and is refused.
 */
const History = z.object({ epoch: Epoch, startedAt: Instant });

/** One row of a source: the position its publisher gave it when it was stored. */
const Place = z.object({ class: Class, at: RowPosition });
export type Place = z.output<typeof Place>;

/** What every request about a grant binds: another generation or epoch is refused. */
const grantRef = { grant: GrantId, generation: z.int().min(1), epoch: Epoch };

/**
 * What a publisher lets one instance have of one source. The generation rises
 * whenever anything it binds changed: the source's rights or its place in the
 * publisher's history. Whatever was read under another generation is void.
 */
export const Grant = z.object({
  ...grantRef,
  origin: InstanceId,
  audience: InstanceId,
  source: SourceId,
  /**
   * Other sources it offers this instance that it holds for the same one. A
   * hint for the operator: it gives the publisher no say over those ids.
   */
  aliases: z.array(SourceId).max(50),
  product: z.string().min(1).max(100),
  operator: z.string().max(500),
  selection: Selection,
  uses: z.array(z.enum(USES)).min(1),
  /** The form records are sent in: what the public scope of the publisher shows. */
  projection: z.literal("public"),
  /** How far back events are served. */
  eventWindowSec: Count,
  rights: z.object({
    /** Names the rights as they were when the grant was made. */
    digest: z.string().regex(/^[0-9a-f]{32}$/),
    license: z.string().min(1),
    attribution: z.string(),
  }),
  issuedAt: Instant,
  /** Nothing received under the grant may be used after this. */
  expiresAt: Instant,
});
export type Grant = z.output<typeof Grant>;

export const ProductsRequest = request("ProductsRequest", { after: SourceId.optional() });
export const ProductsPage = answer("ProductsPage", {
  products: z
    .array(
      z.object({
        source: SourceId,
        aliases: z.array(SourceId).max(50),
        product: z.string(),
        operator: z.string(),
        name: z.string().optional(),
        country: z.string().optional(),
        license: z.string(),
        cadenceSec: Count,
        classes: z.array(Class),
        /** The classes whose ordered events are journalled. */
        events: z.array(Class),
      }),
    )
    .max(500),
  next: SourceId.optional(),
});
export type ProductsPage = z.output<typeof ProductsPage>;

export const GrantsRequest = request("GrantsRequest", {
  /** What the instance wants, all of it: a grant of its that none of these names again is released. */
  selections: z.array(Selection).max(MAX_SELECTIONS),
});
export type GrantsRequest = z.output<typeof GrantsRequest>;

export const GrantsAnswer = answer("GrantsAnswer", {
  history: History,
  /**
   * What the publisher serves this instance in any one minute: pages of every
   * kind, and among them walks of everything begun. More is refused with 429.
   */
  budget: z.object({ pages: z.int().min(1), walks: z.int().min(1) }),
  /** One result for each selection, in the order asked. */
  results: z
    .array(
      z.union([
        z.object({ granted: Grant }),
        z.object({ refused: z.enum(REFUSALS), source: SourceId, detail: z.string().max(500) }),
      ]),
    )
    .max(MAX_SELECTIONS),
});
export type GrantsAnswer = z.output<typeof GrantsAnswer>;

/** Why a publisher will not answer for a grant any more. Each hides what was received at once. */
export const END_REASONS = [
  /** The publisher no longer lets this instance have the source. */
  "denied",
  /** The rights to the source are gone: what was received, its events included, is deleted. */
  "withdrawn",
  "expired",
  "released",
  "unknown",
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Where a grant stands when it is not answered with data. */
export const GrantRefusal = answer("GrantRefusal", {
  grant: GrantId,
  status: z.enum(["stale", "ended", "pending", "invalid"]),
  reason: z.enum([...END_REASONS, "generation", "epoch", "rebuilding", "token"]),
  retryAfterSec: z.int().min(1).optional(),
});
export type GrantRefusal = z.output<typeof GrantRefusal>;

/**
 * What the publisher's last accepted poll of the source carries, and until
 * when: the instants its own readers go by, for a reader that has read as far
 * as the answer covers. Contact between the two instances proves nothing, so
 * nothing here is dated by it. Without a poll there is none, and nothing
 * lapses for want of one.
 */
export const Evidence = z.object({
  polledAt: Instant,
  /** How often the source was polled then, in seconds: when the next poll is due. */
  cadenceSec: Count,
  /** Until when a polled state that names no end of its own stands. */
  statesUntil: Instant,
  /** Until when any other record, except a crowd report, stands at most. */
  recordsUntil: Instant,
});
export type Evidence = z.output<typeof Evidence>;

export const ChecksRequest = request("ChecksRequest", {
  checks: z
    .array(
      z.strictObject({
        ...grantRef,
        /** What the requester's last finished walk left it with; absent before the first. */
        base: Token.optional(),
        /** The last control it applied; absent before the first. */
        controls: EventPosition.optional(),
        /** The last event it has; absent when it follows none. */
        events: EventPosition.optional(),
      }),
    )
    .min(1)
    .max(MAX_CHECKS),
});
export type ChecksRequest = z.output<typeof ChecksRequest>;

export const CheckResult = z.object({
  grant: GrantId,
  /**
   * `unchanged`: the base still answers for the present, until `boundary`.
   * `changed`: a walk would say something new. The rest are the refusals of
   * {@link GrantRefusal}.
   */
  status: z.enum(["unchanged", "changed", "pending", "stale", "ended", "invalid"]),
  reason: GrantRefusal.shape.reason.optional(),
  /** With an unchanged answer: the source version the base answers for. */
  version: Version.optional(),
  /** Replaces the base of an unchanged answer whose source moved without it. */
  base: Token.optional(),
  /** When an unchanged answer stops being one though nothing is written. */
  boundary: Instant.nullable().optional(),
  /** Given with an unchanged answer only: any other base does not cover it. Null before the first poll. */
  evidence: Evidence.nullable().optional(),
  /** Controls wait to be read; they come before anything else. */
  controls: z.boolean(),
  /** Events wait to be read. */
  events: z.boolean(),
  /** The grant's end, extended by a grants request before it is reached. */
  expiresAt: Instant.optional(),
});
export type CheckResult = z.output<typeof CheckResult>;

export const ChecksAnswer = answer("ChecksAnswer", {
  history: History,
  checkedAt: Instant,
  results: z.array(CheckResult).max(MAX_CHECKS),
});
export type ChecksAnswer = z.output<typeof ChecksAnswer>;

export const CurrentRequest = request("CurrentRequest", {
  ...grantRef,
  walk: WalkId,
  /** 1 for the first page of a walk. */
  page: z.int().min(1),
  /** On the first page: what the walk continues from; absent for everything. */
  base: Token.optional(),
  /** On every later page: the `next` of the page before. */
  next: Token.optional(),
  /** On any page: records the requester lacks though a page extended them. */
  bodies: z.array(z.strictObject(Place.shape)).min(1).max(MAX_NAMED_BODIES).optional(),
});
export type CurrentRequest = z.output<typeof CurrentRequest>;

const Item = z.object({ at: RowPosition, version: Version, record: RecordBody });

/**
 * A stretch of a source's rows in the order they were inserted, after `after`
 * and up to `through`. `whole` states every record of the grant in it but
 * those the page withholds, so one held and not listed is gone. `changes` states what became of it since the
 * base: records created or changed, the positions that ended, and those whose
 * deadline alone moved. A record held there at a version after the base that
 * is not restated is gone too.
 *
 * An end is a position the requester was given with the record, never an id:
 * one it does not hold tells it nothing.
 */
export const Interval = z
  .object({
    class: Class,
    after: RowPosition,
    through: RowPosition,
    mode: z.enum(["changes", "whole"]),
    items: z.array(Item),
    ends: z.array(RowPosition).optional(),
    renewals: z
      .array(z.object({ expiresAt: Instant.nullable(), at: z.array(RowPosition).min(1) }))
      .optional(),
  })
  .refine((i) => i.after <= i.through, { message: "an interval ends where it starts or later" })
  .refine((i) => i.mode === "changes" || (i.ends === undefined && i.renewals === undefined), {
    message: "a whole interval states records only",
  });
export type Interval = z.output<typeof Interval>;

export const CurrentPage = answer("CurrentPage", {
  ...grantRef,
  source: SourceId,
  walk: WalkId,
  page: z.int().min(1),
  /** The version the walk continues from; null when it states everything. */
  baseVersion: Version.nullable(),
  /** The source's version when the walk began: what a finished walk covers. */
  startVersion: Version,
  /** The source's version this page was read at. */
  version: Version,
  /** The publisher's clock this page was read at. */
  at: Instant,
  intervals: z.array(Interval),
  /**
   * The records asked for by position, as many as fit, the first asked for
   * first. One that is neither here nor in `gone` nor in `withheld` was not
   * answered, and is to be asked for again. Some are, on every page asked for any.
   */
  bodies: z
    .array(Item.extend({ class: Class }))
    .max(MAX_NAMED_BODIES)
    .optional(),
  /** What was asked for by position and is not in the grant any more. */
  gone: z.array(Place).max(MAX_NAMED_BODIES).optional(),
  /**
   * Records in the grant that no page can carry, asked for or in an interval
   * of this page: they stand, and the requester cannot have them as they are.
   */
  withheld: z.array(Place).optional(),
  next: Token.optional(),
  /** On the last page only. */
  done: z
    .object({
      base: Token,
      boundary: Instant.nullable(),
      /** As of the walk's beginning: a later poll may have said something it does not cover. */
      evidence: Evidence.nullable(),
    })
    .optional(),
}).refine((p) => (p.next === undefined) !== (p.done === undefined), {
  message: "a page names the next one or ends the walk",
});
export type CurrentPage = z.output<typeof CurrentPage>;

export const EventsRequest = request("EventsRequest", {
  ...grantRef,
  /** The last position read; absent to begin as far back as the grant allows. */
  after: EventPosition.optional(),
});
export type EventsRequest = z.output<typeof EventsRequest>;

/** Why a stretch of a source's events is missing. */
export const GAP_REASONS = [
  /** Events of it were deleted at the end of their retention. */
  "retention",
  /** It is older than the grant's event window. */
  "window",
  /** The class was not journalled then. */
  "not_journalled",
  /** Whether the record concerned was in the grant cannot be proved. */
  "unproven",
  /** One event is larger than a page may be. */
  "oversize",
  /** The publisher's history started over. */
  "restore",
] as const;

export const EventGap = z.object({
  reason: z.enum(GAP_REASONS),
  after: EventPosition,
  through: EventPosition,
  class: Class.optional(),
});
export type EventGap = z.output<typeof EventGap>;

export const PeerEvent = z.object({
  at: EventPosition,
  /**
   * `exit`: the record left the grant and goes on elsewhere; what became of it
   * is not said. `delete`: it ended.
   */
  operation: z.enum(["create", "update", "exit", "delete"]),
  class: Class,
  id: z.string().min(1).max(RECORD_ID_MAX_BYTES),
  revision: z.int().min(1),
  journalledAt: Instant,
  /** The record as the public could see it at that change; only on a create or update. */
  record: RecordBody.optional(),
  /** Why it ended; only on a delete. */
  reason: z.enum(TOMBSTONE_REASONS).optional(),
});
export type PeerEvent = z.output<typeof PeerEvent>;

export const EventsPage = answer("EventsPage", {
  ...grantRef,
  source: SourceId,
  after: EventPosition.nullable(),
  /** Everything up to here is in the page, in a gap, or not the requester's. */
  through: EventPosition,
  events: z.array(PeerEvent),
  gaps: z.array(EventGap),
  more: z.boolean(),
});
export type EventsPage = z.output<typeof EventsPage>;

export const ControlsRequest = request("ControlsRequest", {
  /** Also a grant that ended: what was received under it is still subject to these. */
  grant: GrantId,
  epoch: Epoch,
  after: EventPosition.optional(),
});
export type ControlsRequest = z.output<typeof ControlsRequest>;

/**
 * What a receiver applies before anything else. `erase` names one record whose
 * content is to be deleted, its events included, and never taken again.
 * `repair` says a record was erased that may have been in the grant, and does
 * not name it: the receiver deletes everything of the grant and reads it anew.
 */
export const Control = z.union([
  z.object({
    at: EventPosition,
    kind: z.literal("erase"),
    class: Class,
    id: z.string().min(1).max(RECORD_ID_MAX_BYTES),
    erasedAt: Instant,
  }),
  z.object({ at: EventPosition, kind: z.literal("repair") }),
]);
export type Control = z.output<typeof Control>;

export const ControlsPage = answer("ControlsPage", {
  grant: GrantId,
  epoch: Epoch,
  controls: z.array(Control).max(CONTROL_PAGE_LIMIT),
  through: EventPosition,
  more: z.boolean(),
});
export type ControlsPage = z.output<typeof ControlsPage>;

/** Every message by its `type`, as the generated schemas name it. */
export const CONTRACT_MESSAGES = {
  ProductsRequest,
  ProductsPage,
  GrantsRequest,
  GrantsAnswer,
  GrantRefusal,
  ChecksRequest,
  ChecksAnswer,
  CurrentRequest,
  CurrentPage,
  EventsRequest,
  EventsPage,
  ControlsRequest,
  ControlsPage,
} as const;
