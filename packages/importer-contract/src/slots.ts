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
}

/** One typed argument of an operation a reader's `plan` may ask for. */
export interface ArgumentDescriptor {
  type: "string" | "integer" | "instant";
  optional?: true;
  /** What a string must match whole. */
  pattern?: string;
  min?: number;
  max?: number;
}

/**
 * A request the host can make for a reader's `plan`, by id. The descriptor
 * names the arguments only: the host builds the URL, authorizes it, paces it
 * and pays for it.
 */
export interface OperationDescriptor {
  arguments: Readonly<Record<string, ArgumentDescriptor>>;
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
  maxBytes: number;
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
   * - `stated`: it has ended only where the decode says that its answer is whole.
   * - `qualified`: as `ends`, but only for the exact publication the operator
   *   reviewed. A poll that is none publishes nothing, or, where the feed allows
   *   it, withdraws nothing.
   * - `kept`: nothing, whatever the decode says: the source never lists all it has.
   */
  absence: "ends" | "stated" | "qualified" | "kept";
  /**
   * What an answer without any reading is: a failure that keeps the last
   * publication, or a complete one (a fleet with no vehicle out).
   */
  empty: "refused" | "answer";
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

/** What a slot declares about itself as data: nothing here loads its reader. */
export interface SlotDescriptor {
  /** The format, unique within its domain. */
  id: string;
  /** The reader package that decodes it: the module under the domain's `importers/`. */
  family: string;
  kind: "situations" | "measurements" | "features";
  /** The products a feed of this format may carry. */
  products: readonly string[];
  /** The feature and offer kinds and the properties the format emits, which on-demand routing reads. */
  produces?: { kinds: readonly string[]; properties: readonly string[] };
  /**
   * The modes a host may invoke; `reference` follows from the roles' decoders.
   * None for a source only its own acquisition can read.
   */
  modes: readonly Exclude<DecodeMode, "reference">[];
  roles: Readonly<Record<string, RoleDescriptor>>;
  /** The public facts the reader needs beyond the mandatory ones. An absent required one refuses the decode. */
  facts?: Readonly<Partial<Record<FactName, "required" | "optional">>>;
  operations?: Readonly<Record<string, OperationDescriptor>>;
  state?: StateDescriptor;
  limits?: Partial<InvocationLimits>;
  lane?: Lane;
  /** Source formats its records may name besides the slot's own and its decoders'. */
  sourceFormats?: readonly string[];
  /** Why no worker may acquire the format until its source is qualified. */
  acquisitionBlocked?: string;
  /** Set where the modes and roles do not tell; see `Delivery`. */
  delivery?: "generation" | "session";
  completeness?: Partial<CompletenessFacts>;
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
  /** Records may name the service that issued them, which is then credited beside the feed. */
  credits?: "issuer";
  claims?: ClaimFacts;
  /** Hold acquisition roles provisionally until publication succeeds. */
  transactionalRoles?: true;
  /** Reject the whole candidate if any canonical record fails; retain role state until publication. */
  atomicCandidate?: true;
  /** Revalidate source-clock freshness even when HTTP confirms held bytes unchanged. */
  reparseUnchanged?: true;
  /** Fail the whole measurement publication on any canonical rejection. */
  atomicMeasurements?: true;
  /** Retained responses must be decoded and their publisher clock validated even after HTTP 304. */
  sourceClock?: true;
  /** What the service asks the publisher for besides the feed's endpoints, which an operator reviews with them. */
  alsoRequests?: readonly string[];
}

/** The key of a slot, or of an auxiliary operation, in every registry, index and message. */
export const slotKey = (domain: string, format: string): string => `${domain}/${format}`;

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
