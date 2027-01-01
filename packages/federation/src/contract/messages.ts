import {
  CONFIGURED_INSTANCE_ID_PATTERN,
  MAX_INSTANCE_ID_LENGTH,
  RECORD_CLASSES,
  RECORD_ID_MAX_BYTES,
} from "@openconditions/model";
import { z } from "zod";
import { PROTOCOL_VERSION, Selection, SourceId, USES } from "./selection.js";

/**
 * Every message of the pull contract. The schemas are the contract: the JSON
 * Schemas, the OpenAPI document and the types are derived from them. Each
 * message is the JSON body of a signed POST or of its signed answer, and names
 * the instance it is from and the one it is for, so a signature under a key
 * the two share never carries it to a third.
 *
 * A request with a field its schema does not know is refused, at any depth:
 * passing over it could give more than was asked for. Such a field in an
 * answer is passed over, at any depth, and never kept.
 *
 * Numbers that order things (versions, ordinals, positions) are safe
 * integers. An instant is RFC 3339 with an offset.
 */

/** Records of one class a page examines as a unit: what is resent whole when it cannot be told apart. */
export const REPAIR_UNIT_ROWS = 32;

/**
 * Bytes one page may take for all it says of rows: bodies, events, and every
 * position and gap. What a page says besides fits what is left of its bound.
 */
export const PAGE_MAX_BODY_BYTES = 900_000;

/** Grants one request may ask for, which is all an instance holds of another, and grants one check may name. */
export const MAX_SELECTIONS = 500;
export const MAX_CHECKS = 200;

/**
 * Different selections a publisher keeps for one instance: those granted now
 * and those that ended while it may still ask for erasures under them. Room
 * to change every selection nine times in that while.
 */
export const MAX_RETAINED_SELECTIONS = MAX_SELECTIONS * 10;

/** Bytes one grant, or one product, takes at most in its message. */
export const ENTRY_MAX_BYTES = 8192;

/** Products one page lists at most. */
export const MAX_PRODUCTS = 100;

/** Records a request may ask for by their position. */
export const MAX_NAMED_BODIES = 200;

/** Controls one page carries at most. */
export const CONTROL_PAGE_LIMIT = 200;

/** The last ordinal of a version: a position that covers every event of it. */
export const LAST_ORDINAL = 2_147_483_647;

const InstanceId = z.string().max(MAX_INSTANCE_ID_LENGTH).regex(CONFIGURED_INSTANCE_ID_PATTERN);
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
/**
 * Why something is so, in an answer. What to do follows from what it comes
 * with, never from a reason alone, so a publisher can add one and a receiver
 * that does not know it loses nothing.
 */
const Reason = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z_]*$/);
/** A record as its schema has it; admission validates it against the registry. */
const RecordBody = z.record(z.string(), z.unknown());

/** Where an event or an erasure stands in its source: the version it was published at, and its place in it. */
export const EventPosition = z.object({
  version: Version,
  ordinal: z.int().min(0).max(LAST_ORDINAL),
});
export type EventPosition = z.output<typeof EventPosition>;
const AskedPosition = z.strictObject(EventPosition.shape);

/**
 * Which installation of the origin answers: the epoch of its journal and when that
 * began. An instance restored after a loss has a later one; the one it replaces, should it still
 * run, has the earlier and is refused. A later one voids all that was received
 * under the one before.
 */
export const History = z.object({ epoch: Epoch, startedAt: Instant });
export type History = z.output<typeof History>;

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
    history: History,
    ...shape,
  });

/** One row of a source: the position its publisher gave it when it was stored. */
const Place = z.object({ class: Class, at: RowPosition });
export type Place = z.output<typeof Place>;
const placeKey = (place: Place) => `${place.class} ${place.at}`;
const distinctPlaces = (places: Place[]) => new Set(places.map(placeKey)).size === places.length;

/** What every request about a grant binds: another generation or epoch is refused. */
const grantRef = { grant: GrantId, generation: z.int().min(1), epoch: Epoch };

/** Aliases one grant or product names at most. */
export const MAX_ALIASES = 20;

/**
 * What a publisher lets one instance have of one source. The generation rises
 * whenever anything it binds changed: the source's rights or its place in the
 * publisher's history. Whatever was read under another generation is void.
 */
export const Grant = z.object({
  ...grantRef,
  /** Delete retained events from these or earlier generations, even after a lost refusal. */
  withdrawnThrough: Count.optional(),
  source: SourceId,
  /** The name of the selection granted: the hash of its canonical form. */
  selection: z.string().regex(/^[0-9a-f]{32}$/),
  /**
   * Other sources it offers this instance that it holds for the same one. A
   * hint for the operator: it gives the publisher no say over those ids.
   */
  aliases: z.array(SourceId).max(MAX_ALIASES),
  product: z.string().min(1).max(100),
  operator: z.string().max(500),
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
        aliases: z.array(SourceId).max(MAX_ALIASES),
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
    .max(MAX_PRODUCTS),
  /** What to ask after for the next page: the last source of this one. */
  next: SourceId.optional(),
});
export type ProductsPage = z.output<typeof ProductsPage>;

export const GrantsRequest = request("GrantsRequest", {
  /** What the instance wants, all of it: a grant of its that none of these names again is released. */
  selections: z.array(Selection).max(MAX_SELECTIONS),
});
export type GrantsRequest = z.output<typeof GrantsRequest>;

export const GrantsAnswer = answer("GrantsAnswer", {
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
        z.object({
          /** One of {@link REFUSALS}, or a later one. */
          refused: Reason,
          detail: z.string().max(500),
          withdrawnThrough: Count.optional(),
        }),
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
/** What this build states of a grant it gives no data for. */
export type RefusalReason = EndReason | "generation" | "epoch" | "rebuilding" | "token";

/** Where a grant stands when it is not answered with data. */
export const GrantRefusal = answer("GrantRefusal", {
  grant: GrantId,
  status: z.enum(["stale", "ended", "pending", "invalid"]),
  /** One of {@link END_REASONS} with `ended`. An end for any other reason is as `denied`. */
  reason: Reason,
  retryAfterSec: z.int().min(1).optional(),
});
export type GrantRefusal = z.output<typeof GrantRefusal>;

/**
 * What the publisher's polls of the source carry, and until when: the instants
 * its own readers go by, for a reader that has read as far as the answer
 * covers. Each is dated by the last poll that read all of its kind. A crowd
 * report goes by its own deadline alone. Contact between the two instances
 * proves nothing, so nothing here is dated by it. Without a poll there is none,
 * and nothing lapses for want of one.
 */
export const Evidence = z.object({
  polledAt: Instant,
  /** Start of that same accepted attempt, while retained. Only for scheduling. */
  pollStartedAt: Instant.optional(),
  /** Seconds between poll starts. */
  cadenceSec: Count,
  /** Until when a reading stands at most. */
  readingsUntil: Instant,
  /** Until when an offer stands at most. */
  offersUntil: Instant,
  /** Until when a situation or a feature stands at most. */
  recordsUntil: Instant,
});
export type Evidence = z.output<typeof Evidence>;

const distinctGrants = (rows: { grant: string }[]) =>
  new Set(rows.map((r) => r.grant)).size === rows.length;

export const ChecksRequest = request("ChecksRequest", {
  checks: z
    .array(
      z.strictObject({
        ...grantRef,
        /** What the requester's last finished walk left it with; absent before the first. */
        base: Token.optional(),
        /** How far it read the erasures; absent before the first. */
        controls: AskedPosition.optional(),
        /** How far it read the events; absent before the first. */
        events: AskedPosition.optional(),
      }),
    )
    .min(1)
    .max(MAX_CHECKS)
    .refine(distinctGrants, "each grant occurs exactly once"),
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
  /**
   * With an unchanged or changed answer; null before the first poll. An
   * unchanged base is covered by it, so it takes the place of the one held. To a
   * changed one it only brings earlier ends, which apply at once.
   */
  evidence: Evidence.nullable().optional(),
  /** Erasures wait to be read; they come before anything else. */
  controls: z.boolean(),
  /** Events of the classes granted with them wait to be read. */
  events: z.boolean(),
  /** The grant's end, extended by a grants request before it is reached. */
  expiresAt: Instant.optional(),
});
export type CheckResult = z.output<typeof CheckResult>;

export const ChecksAnswer = answer("ChecksAnswer", {
  checkedAt: Instant,
  results: z
    .array(CheckResult)
    .max(MAX_CHECKS)
    .refine(distinctGrants, "each grant occurs exactly once"),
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
  bodies: z
    .array(z.strictObject(Place.shape))
    .min(1)
    .max(MAX_NAMED_BODIES)
    .refine(distinctPlaces, "a position is named once")
    .optional(),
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
const Stretch = z.object({
  class: Class,
  after: RowPosition,
  through: RowPosition,
  mode: z.enum(["changes", "whole"]),
  items: z.array(Item),
  ends: z.array(RowPosition).optional(),
  renewals: z
    .array(z.object({ expiresAt: Instant.nullable(), at: z.array(RowPosition).min(1) }))
    .optional(),
});

/** An interval makes at most one statement per position, whatever its kind. */
export function validIntervalPositions(i: z.output<typeof Stretch>): boolean {
  if (i.after > i.through) return false;
  if (i.mode === "whole" && (i.ends !== undefined || i.renewals !== undefined)) return false;
  const seen = new Set<number>();
  const accept = (at: number) => {
    if (at <= i.after || at > i.through || seen.has(at)) return false;
    seen.add(at);
    return true;
  };
  let last = i.after;
  for (const item of i.items) {
    if (item.at <= last || !accept(item.at)) return false;
    last = item.at;
  }
  for (const at of i.ends ?? []) if (!accept(at)) return false;
  for (const group of i.renewals ?? []) if (!group.at.every(accept)) return false;
  return true;
}

export const Interval = Stretch.refine(validIntervalPositions, "inconsistent interval positions");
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
   * What the source's polls carry, as far as the walk covers them. Each end
   * is the earliest seen from the beginning of the walk through this page. On the last
   * page it takes the place of the one held. On any other it only brings
   * earlier ends, which apply at once.
   */
  evidence: Evidence.nullable(),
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
    })
    .optional(),
})
  .refine((p) => (p.next === undefined) !== (p.done === undefined), {
    message: "a page names the next one or ends the walk",
  })
  .refine(
    (page) =>
      page.intervals.every((interval) =>
        interval.items.every((item) => item.version <= page.version),
      ) &&
      (page.bodies ?? []).every((body) => body.version <= page.version) &&
      distinctPlaces([...(page.bodies ?? []), ...(page.gone ?? []), ...(page.withheld ?? [])]),
    "a position is answered twice or a body is newer than its page",
  );
export type CurrentPage = z.output<typeof CurrentPage>;

/** A named reply answers at least one request. Only an interval may withhold an unasked position. */
export function answersNames(request: CurrentRequest, page: CurrentPage): boolean {
  const asked = new Set((request.bodies ?? []).map(placeKey));
  const count = asked.size;
  for (const body of page.bodies ?? []) {
    if (body.version > page.version || !asked.delete(placeKey(body))) return false;
  }
  for (const place of page.gone ?? []) if (!asked.delete(placeKey(place))) return false;
  if (page.withheld?.length) {
    // Intervals of one class are consecutive, with no gaps.
    const stretches = new Map<string, { after: number; through: number }>();
    for (const interval of page.intervals) {
      const first = stretches.get(interval.class)?.after ?? interval.after;
      stretches.set(interval.class, { after: first, through: interval.through });
    }
    const seen = new Set([...(page.bodies ?? []), ...(page.gone ?? [])].map(placeKey));
    for (const place of page.withheld) {
      const key = placeKey(place);
      if (seen.has(key)) return false;
      seen.add(key);
      if (asked.delete(key)) continue;
      const stretch = stretches.get(place.class);
      if (stretch === undefined || place.at <= stretch.after || place.at > stretch.through)
        return false;
    }
  }
  return count === 0 || asked.size < count;
}

export const EventsRequest = request("EventsRequest", {
  ...grantRef,
  /** The last position read; absent to begin as far back as the grant allows. */
  after: AskedPosition.optional(),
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
] as const;

export type GapReason = (typeof GAP_REASONS)[number];

export const EventGap = z.object({
  reason: Reason,
  after: EventPosition,
  through: EventPosition,
  class: Class.optional(),
});
export type EventGap = z.output<typeof EventGap>;

const eventHead = {
  at: EventPosition,
  class: Class,
  /** Where the record stands among the source's rows of its class: what its erasure names. */
  position: RowPosition,
  id: z.string().min(1).max(RECORD_ID_MAX_BYTES),
  revision: z.int().min(1),
  journalledAt: Instant,
};

/**
 * One change of a record. `create` and `update` carry it as the public could
 * see it at that change. `exit`: it left the grant and goes on elsewhere; what
 * became of it is not said. `delete`: it ended, for `reason`.
 */
export const PeerEvent = z.discriminatedUnion("operation", [
  z.object({ ...eventHead, operation: z.literal("create"), record: RecordBody }),
  z.object({ ...eventHead, operation: z.literal("update"), record: RecordBody }),
  z.object({ ...eventHead, operation: z.literal("exit") }),
  /** One of the model's tombstone reasons, or a later one, which reads as `withdrawn`. */
  z.object({ ...eventHead, operation: z.literal("delete"), reason: Reason }),
]);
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
  after: AskedPosition.optional(),
});
export type ControlsRequest = z.output<typeof ControlsRequest>;

/**
 * What a receiver applies before anything else, and the only kind this build
 * knows. `erase` names the place of a
 * record whose content is to be deleted, its events included, and never taken
 * again. It is told to everyone whose grant covers the class: whoever holds
 * the record was given its position with it, and a position nobody gave it
 * tells a receiver nothing. `referred`: another record of the source named
 * the erased one, which a receiver that does not know the position may hold.
 */
export const Control = z.object({
  at: EventPosition,
  kind: z.literal("erase"),
  class: Class,
  position: RowPosition,
  referred: z.boolean(),
});
export type Control = z.output<typeof Control>;

/**
 * A control of a kind this build does not know, by what every kind has. It is
 * passed over and counted: a kind may be added to this version of the protocol
 * only if it loosens something, so whoever does not know it shows too little
 * and never too much. One that demands something takes a new version.
 */
export const UnknownControl = z.object({
  at: EventPosition,
  kind: Reason.refine((kind) => kind !== "erase", "an erasure names its place").meta({
    not: { const: "erase" },
  }),
});
export type UnknownControl = z.output<typeof UnknownControl>;

/** Whether a control is one this build applies. */
export const isErasure = (control: Control | UnknownControl): control is Control =>
  control.kind === "erase";

export const ControlsPage = answer("ControlsPage", {
  grant: GrantId,
  epoch: Epoch,
  controls: z.array(z.union([Control, UnknownControl])).max(CONTROL_PAGE_LIMIT),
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

/**
 * The most bytes of each message, as its JSON is sent in UTF-8. Both sides
 * hold it: nothing larger is sent, and a body is read no further.
 */
export const MESSAGE_MAX_BYTES: Readonly<Record<keyof typeof CONTRACT_MESSAGES, number>> = {
  ProductsRequest: 4096,
  ProductsPage: 1_048_576,
  GrantsRequest: 2_097_152,
  GrantsAnswer: 4_194_304,
  GrantRefusal: 4096,
  ChecksRequest: 1_048_576,
  ChecksAnswer: 1_048_576,
  CurrentRequest: 65_536,
  CurrentPage: 1_048_576,
  EventsRequest: 4096,
  EventsPage: 1_048_576,
  ControlsRequest: 4096,
  ControlsPage: 65_536,
};
