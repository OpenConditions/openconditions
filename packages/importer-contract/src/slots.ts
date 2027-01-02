import type { ZodType } from "zod";
import type { FactName } from "./facts.js";
import type { InvocationLimits } from "./messages.js";

/**
 * How a slot is decoded:
 *
 * - `full`: the payloads of every data role as one answer.
 * - `status`: the live states alone, placed through the index of the last full decode.
 * - `cell`: one grid cell's answer of an on-demand feed.
 * - `stream`: the one document of the `main` role, read as it arrives.
 * - `reference`: a reference role's table, for later decodes to join against.
 */
export const DECODE_MODES = ["full", "status", "cell", "stream", "reference"] as const;

export type DecodeMode = (typeof DECODE_MODES)[number];

/** The records of a decode by class; `revisions` are the revisions of its observations. */
export const RECORD_CLASSES = [
  "situations",
  "features",
  "observations",
  "offers",
  "revisions",
] as const;

export type RecordClass = (typeof RECORD_CLASSES)[number];

/** What a batch of an answer may hold: the records of a decode, or the `items` of an auxiliary operation. */
export const RESULT_CLASSES = [...RECORD_CLASSES, "items"] as const;

export type ResultClass = (typeof RESULT_CLASSES)[number];

/**
 * One endpoint role a format reads. A role with `decoders` holds reference data
 * (a site table, a station registry) that one of those decoders reads; a role
 * without is a payload the format decodes itself.
 */
export interface RoleDescriptor {
  /**
   * Whether a poll needs the role: an optional role that fails with nothing
   * held leaves the poll to go on without it.
   */
  required: boolean;
  decoders?: readonly string[];
  /**
   * Set on a role whose answers are web pages the format reads. For any other
   * role a page is no data: a publisher's error, sign-in or maintenance notice.
   */
  html?: true;
  /**
   * A role whose answers hold only the changes since the previous one, over
   * the snapshot the named role holds: a poll decodes every answer since that
   * role's last fetch, oldest first, and a fresh snapshot starts them anew.
   */
  accumulatesSince?: string;
  /**
   * How far back an answer of changes reaches (the publisher's window): a
   * role failing for longer has missed changes, so its snapshot is fetched
   * afresh. Unset, any failure is such a gap.
   */
  changesWindowSec?: number;
  /**
   * A role of live states only, of what the other data roles describe: a
   * poll that fetches no other role reads it in `status` mode, without the
   * snapshot.
   */
  status?: boolean;
  /**
   * Set on an optional role that states what is current beside the required ones,
   * in answers no poll reads alone: while it fails, they do not confirm what it
   * said last. A `status` role is one in any case.
   */
  live?: true;
  /**
   * Set on a `status` role whose every answer lists all the states its publisher
   * holds now, so that the readings a `status` decode gives it are every
   * polled change-only reading of the source: one stored and not among them
   * has ended. That takes an index placing every point the full decode
   * published, so one built without a fresh list, or while a shrink was
   * withheld, ends none. Unset, a poll of live states alone ends none. Never
   * set on a role of changes (`accumulatesSince`).
   */
  states?: "whole";
  /**
   * An optional role the format's offers are read from. A poll that goes on
   * without it cannot state them: the stored offers still valid stay, with
   * the components' references to them, instead of being withdrawn.
   */
  offers?: boolean;
  /**
   * Set on an optional role that only describes what the other roles list, such
   * as the shapes, names or details of their records: none of their records or
   * readings comes or goes by it. What is missing of it is a warning, and the
   * lists say as much as ever of what has ended.
   */
  beside?: true;
}

/** What an argument's value may be traced to besides the answers of an operation. */
export const ARGUMENT_ORIGINS = ["retained", "state"] as const;

/**
 * One typed argument of an operation a reader's `plan` may ask for. The host
 * checks a value against all of it before it builds a request from it.
 */
export interface ArgumentDescriptor {
  type: "string" | "integer" | "instant";
  optional?: true;
  /** What a string must match whole. */
  pattern?: string;
  /** The only strings allowed. */
  values?: readonly string[];
  min?: number;
  max?: number;
  /** How long before the poll an instant may lie; none lies after it. Unset, any time before. */
  beforeSec?: number;
  /**
   * Where a string must occur as a word of its own: in an answer this poll had
   * from one of these operations, among the `retained` ids or in the `state`
   * the host gave the plan. A value found in none of them is one the reader
   * never received. Needs a `pattern`, or `values`, which already name them all.
   */
  from?: readonly string[];
}

/**
 * A request the host can make for a reader's `plan`, by id. The reader names
 * the id and the arguments; the host builds the URL, authorizes it, paces it
 * and pays for it.
 */
export interface OperationDescriptor {
  /** The endpoint role whose URL is asked, `{name}` in it standing for an argument. */
  role?: string;
  /**
   * The URL asked, for a request no endpoint of the feed names. An operator
   * reviews it with the feed.
   */
  url?: string;
  /** Query parameters added to the URL; one whose argument is absent is left out. */
  query?: Readonly<Record<string, string>>;
  accept?: string;
  arguments: Readonly<Record<string, ArgumentDescriptor>>;
  /** Statuses that are an answer without a body, besides a success with one. */
  answers?: readonly number[];
  /** How many of these one poll may ask for. */
  most: number;
  /** How often one poll may ask for the very same; once, unless a check needs it again. */
  repeats?: number;
}

/** How the host acquires a feed through its reader's plan, and what that may cost. */
export interface AcquisitionDescriptor {
  /** What the errors of the acquisition call the publisher. */
  name: string;
  /** Only a feed one of whose endpoints has a `plan` is acquired by it; unset, every feed is. */
  byEndpoint?: true;
  /** How many times a poll may ask the reader for its next step. */
  rounds: number;
  /** Requests as sent, retries included. */
  requests: number;
  /** Each answer's body, and all of them together, in bytes. */
  answerBytes: number;
  totalBytes: number;
  /** The time all requests may take together, waits included. */
  timeoutSec: number;
  /** How often a refused or failed request is sent again. */
  retries?: number;
  /**
   * Requests are paid from a daily budget and a store of downloads that every
   * worker behind one address shares: nothing without them may ask.
   */
  sharedBudget?: true;
  /**
   * The span before the poll that the answers of `operation` must cover without
   * a gap before the plan may finish: an answer with a status in `notBy`, or a
   * request that names the argument `unless`, covers nothing.
   */
  covers?: {
    operation: string;
    start: string;
    end: string;
    spanSec: number;
    notBy: readonly number[];
    unless?: string;
  };
}

/**
 * The messages of a rolling bulletin the host keeps between polls and has
 * decoded with the new ones, since the bulletin names no predecessor itself.
 * Each states its id as a word of its own and its clocks as instants with their
 * offsets, by which the host holds the reader to them. One still in force is
 * taken back only where another message names it, or one it builds on.
 */
export interface MessageWindowDescriptor {
  /** The endpoint role whose messages these are. */
  role: string;
  /** The operation that answers with one message. */
  operation: string;
  /** How long after its publication a message is kept, which also bounds how long it may be in force. */
  keepSec: number;
  /** How far ahead of the poll a publisher's clock may be. */
  aheadSec: number;
  messages: number;
  bytes: number;
}

/** The arguments of an operation, by name. */
export type OperationArguments = Readonly<Record<string, string | number>>;

/**
 * Reading a provider's answer that is no payload of a feed: a map extract, a
 * registry of feeds, the constants of a station. One body goes in and items
 * come out. The host makes the request and decides what the items are good
 * for: an item is data, never a permission. A slot reads what a feed
 * publishes; this is for the rest.
 */
export interface AuxiliaryDescriptor<T = unknown> {
  /** Unique within its domain. */
  id: string;
  /** The reader package that has it: the module under the domain's `importers/`. */
  family: string;
  arguments?: Readonly<Record<string, ArgumentDescriptor>>;
  /** What each item must be; the host refuses the whole answer over one that is not. */
  item: ZodType<T>;
  limits?: Partial<InvocationLimits>;
}

/** State a reader proposes and the host keeps between polls. */
export interface StateDescriptor {
  /** The version this reader writes. */
  version: number;
  /** The versions it reads, its own included. */
  reads: readonly number[];
  /**
   * The service holds each proposed state against the one before it and against
   * the answers, so it has to read them too: it takes the versions in `reads`
   * and runs no reader that writes another.
   */
  checked?: true;
  maxBytes: number;
  /**
   * The member under which a state written as JSON keeps documents whole, as
   * strings. They are emptied once the source may keep no document, and the
   * reader goes on from what is left: its clocks and ids, or what the publisher
   * ended before could come back.
   */
  documents?: string;
}

/**
 * Where a decode runs: beside other small jobs, alone among the large ones, or
 * in the child that keeps a stream's reference tables. A small slot's decode
 * moves to the large lane when its inputs outgrow a small child's heap.
 */
export type Lane = "small" | "large" | "stream";

/** What a slot's answers prove by what they lack. */
export interface CompletenessFacts {
  /**
   * What becomes of a stored record a poll does not hold:
   *
   * - `ends`: it has ended, unless the decode says that its answer is not whole.
   * - `stated`: it has ended only where the decode says explicitly, of that very
   *   class of records, that its answer is whole. Silence says nothing.
   * - `qualified`: as `ends`, but only for the exact publication the operator
   *   reviewed. A poll that is none publishes nothing, or, where the feed allows
   *   it, withdraws nothing.
   * - `kept`: nothing, whatever the decode says: the source never lists all it has.
   *
   * None of them holds where the host has a doubt of its own that the answers
   * came whole: then nothing ends by being absent.
   */
  absence: "ends" | "stated" | "qualified" | "kept";
  /**
   * Whether an id stands for the same thing from one answer to the next:
   *
   * - `stable`: an answer that puts others in the place of more than half of them
   *   at once is held back until further answers go on with the same list, as a
   *   shrink is.
   * - `renewed`: the publisher gives the same thing another id as it goes, such as
   *   a warning with each update, so nothing is told by that.
   */
  ids: "stable" | "renewed";
  /**
   * What an answer without any reading is: a failure that keeps the last
   * publication, or a complete one (a fleet with no vehicle out).
   */
  empty: "refused" | "answer";
  /**
   * Whether an answer cut short shows: `marked` where it then does not parse
   * (JSON, XML, an archive), `unmarked` for a table or a text, which cut at the
   * end of a row reads as a shorter one. Of the latter a drop to half of what was
   * published or less is held back until further answers go on with the same
   * list, as a drop to nothing is of any format.
   */
  end: "marked" | "unmarked";
  /**
   * `covered`: the decode states which stations and channels its metadata
   * covers now, and a stored reading still shown that is not covered refuses the
   * poll, since its place or its terms would no longer be known.
   */
  readings?: "covered";
}

/** What may be kept of what the host fetched, beyond what the feed's rights already decide. */
export interface RetentionFacts {
  /** `never`: its bodies stay out of the raw archive whatever the feed's rights allow. */
  raw: "by-rights" | "never";
  /**
   * Where a feed's own held answers and validators live. On `disk` they outlive
   * a restart, for a publisher whose many files a cold start would ask for again.
   */
  acquisition: "memory" | "disk";
}

/**
 * An identity only one live feature of the source may hold. The host compares
 * the claims of a poll with those of the records it keeps, under the source's
 * lock, which a reader can never see.
 */
export interface ClaimFacts {
  /** How two spellings of one id are told to be the same. */
  scheme: "emi3";
  /** The members of a feature's `extras` that hold the ids it claims. */
  extras: readonly string[];
}

/**
 * A part of a slot's answer an operator may leave out, by what goes with it: a
 * record is kept only if every output that claims it is selected, so a lane's
 * speed needs both the speeds and the lanes. The reader still reads everything;
 * the host leaves the rest out once it has worked out what is kept.
 */
export interface OutputDescriptor {
  /** What an operator is told it is. */
  title: string;
  /** Readings of these properties, and the components that only report one of them. */
  properties?: readonly string[];
  /** The components of its features, and every reading about one. */
  components?: true;
  /** The situations the host or the reader derives from its readings. */
  situations?: true;
  /** What its readings were: the samples and the summaries made of them. */
  history?: true;
  /** It is nothing without one of these outputs. */
  needs?: readonly string[];
}

/** What a slot declares about itself as data: nothing here loads its reader. */
export interface SlotDescriptor {
  /** The format, unique within its domain. */
  id: string;
  /** The reader package that decodes it: the module under the domain's `importers/`. */
  family: string;
  /**
   * What runs the family: a file for Node unless it says `native`, an
   * executable of the `importers/` workspace. Every slot of a family agrees.
   */
  target?: "native";
  kind: "situations" | "measurements" | "features";
  /** The products a feed of this format may carry. */
  products: readonly string[];
  /** The feature and offer kinds and the properties the format emits, which on-demand routing reads. */
  produces?: { kinds: readonly string[]; properties: readonly string[] };
  /** What of its answer can be left out, by name; none where it is one whole. */
  outputs?: Readonly<Record<string, OutputDescriptor>>;
  /** Every measured place is a point of a road, never a stretch of it. */
  places?: "points";
  /**
   * The modes a host may invoke; `reference` follows from the roles' decoders.
   * None for a source only its own acquisition can read.
   */
  modes: readonly Exclude<DecodeMode, "reference">[];
  roles: Readonly<Record<string, RoleDescriptor>>;
  /** The public facts the reader needs beyond the mandatory ones. An absent required one refuses the decode. */
  facts?: Readonly<Partial<Record<FactName, "required" | "optional">>>;
  /** The requests its reader's `plan` may ask for; `acquisition` says what they may cost. */
  operations?: Readonly<Record<string, OperationDescriptor>>;
  acquisition?: AcquisitionDescriptor;
  state?: StateDescriptor;
  messageWindow?: MessageWindowDescriptor;
  limits?: Partial<InvocationLimits>;
  lane?: Lane;
  /** Source formats its records may name besides the slot's own and its decoders'. */
  sourceFormats?: readonly string[];
  /** Set where the modes, the roles and the acquisition do not tell; see `Delivery`. */
  delivery?: "generation";
  completeness?: Partial<CompletenessFacts>;
  /**
   * How far beyond its cell a place of a cell's answer may lie; absent, no
   * further. `circle` is anywhere in the circle the request names (`{radiusKm}`).
   * A number is so many kilometres from the cell's edge, for an object that only
   * reaches into the cell and stands at its centre, or a service that answers
   * with the nearest ones. The host keeps nothing from beyond.
   */
  cellReach?: "circle" | number;
  /**
   * `restated`: every poll restates each transient reading still in effect (the
   * latest position of every vehicle out), so a transient series that a poll
   * with readings does not restate has ended, such as the place a vehicle has
   * since moved on from.
   */
  transient?: "restated";
  retention?: Partial<RetentionFacts>;
  /**
   * All of a poll belongs together: it is accepted only if every due role
   * answered, no record was rejected or withheld, no stored station or channel
   * went missing and every stored reading still has the credit of its station.
   */
  coherent?: true;
  /** The publisher's cache headers say when each answer may be asked for again; its refusals hold off the whole source. */
  pacing?: "cache-lifetime";
  /** Records may be shown no longer than the HTTP answer they came in counts as fresh. */
  shownWhile?: "http-fresh";
  /**
   * Whom a record names and is then credited to beside the feed: the service
   * that may have issued it, or the publisher it was taken from, whose licence
   * it comes under in place of the feed's.
   */
  credits?: "issuer" | "upstream";
  claims?: ClaimFacts;
  /** Hold acquisition roles provisionally until publication succeeds. */
  transactionalRoles?: true;
  /** Reject the whole candidate if any canonical record fails; retain role state until publication. */
  atomicCandidate?: true;
  /**
   * Read the held answer again although HTTP confirms it unchanged, since what it
   * says depends on the time of the poll: its source clock, or a planned end.
   */
  reparseUnchanged?: true;
  /** Fail the whole measurement publication on any canonical rejection. */
  atomicMeasurements?: true;
  /** Retained responses must be decoded and their publisher clock validated even after HTTP 304. */
  sourceClock?: true;
  /**
   * Every decode states the publisher's own `clocks`, which the publication
   * holds against those of earlier polls; one without them is refused.
   */
  ordersReports?: true;
  /** What the service asks the publisher for besides the feed's endpoints, which an operator reviews with them. */
  alsoRequests?: readonly string[];
}

/** The key of a slot, or of an auxiliary operation, in every registry, index and message. */
export const slotKey = (domain: string, format: string): string => `${domain}/${format}`;

/** The slot's acquisition where a feed with these endpoints is acquired by its reader's plan. */
export function plannedBy(
  slot: SlotDescriptor,
  feed: { endpoints: Readonly<Record<string, object>> },
): AcquisitionDescriptor | undefined {
  const { acquisition } = slot;
  const planned = Object.values(feed.endpoints).some((endpoint) => Object.hasOwn(endpoint, "plan"));
  return acquisition?.byEndpoint && !planned ? undefined : acquisition;
}

/**
 * {@link plannedBy} where the plan is the whole poll: it asks for everything,
 * and the reader decodes the answers themselves, over its state if it keeps one.
 * The plan of a bulletin fills one role of an ordinary poll, and a generation
 * follows its index.
 */
export const sessionOf = (
  slot: SlotDescriptor,
  feed: Parameters<typeof plannedBy>[1],
): AcquisitionDescriptor | undefined =>
  slot.messageWindow === undefined && slot.delivery !== "generation"
    ? plannedBy(slot, feed)
    : undefined;

/** The decoders of a slot's reference roles. */
export const decodersOf = (slot: SlotDescriptor): string[] => [
  ...new Set(Object.values(slot.roles).flatMap((role) => role.decoders ?? [])),
];

/** The source formats a record of the slot may name. */
export const sourceFormatsOf = (slot: SlotDescriptor): ReadonlySet<string> =>
  new Set([slot.id, ...decodersOf(slot), ...(slot.sourceFormats ?? [])]);

/** The record classes a decode of the slot may return; the host refuses any other. */
export function recordClassesOf(slot: SlotDescriptor): ReadonlySet<RecordClass> {
  switch (slot.kind) {
    case "situations":
      return new Set(["situations"]);
    case "measurements":
      return new Set(["features", "observations", "situations"]);
    case "features":
      return new Set(["features", "observations", "offers", "revisions"]);
  }
}
