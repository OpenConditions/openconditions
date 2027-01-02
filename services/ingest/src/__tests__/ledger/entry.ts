import type { Delivery, RecordClass } from "@openconditions/importer-contract";

/** A body: a file by its path below `packages/`, its fixture directory left out, or the bytes themselves. */
export type Body = string | Buffer;

/** What a decode is to give, by class; a class that is left out is to be empty. */
export type Gives = Readonly<Partial<Record<Exclude<RecordClass, "revisions">, number>>>;

/** One invocation of a built importer. */
export interface Call {
  /** A feed of the catalogue, or the fields of one no publisher has. */
  feed: string | Readonly<Record<string, unknown>>;
  /** The instant the payloads were fetched at. */
  at: string;
  payloads: Readonly<Record<string, Body | readonly Body[]>>;
  /** The fixture is part of a longer answer, so the feed's own snapshot contract is left out. */
  excerpt?: true;
  /** The slot's reference decoders by role, each with a document it reads. */
  tables?: Readonly<Record<string, { decoder: string; document: Body }>>;
  gives: Gives;
}

/** A whole acquisition by the reader's plan, and the decode of what it was answered. */
export interface PlannedCall extends Pick<Call, "at" | "gives"> {
  feed: string;
  /** Ids the host still holds, where the slot asks for them. */
  retained?: readonly string[];
  /** The publisher: a body, or a status without one. */
  answer: (operation: string, args: Readonly<Record<string, string | number>>) => Body | number;
  /** What the plan asks for, by operation. */
  asks: Readonly<Record<string, number>>;
}

/**
 * What a slot's reader lets pass of a body that is no whole answer, by role.
 * Any other such body fails the decode, alone and beside good ones:
 *
 * - `cut-row`: a table cut at the end of a row, which has no end mark. The host
 *   holds back a drop to half of what was published or less.
 * - `beside`: a body beside the list, of which no record depends. It is left out
 *   and counted as malformed. The descriptor says the same of its role, unless
 *   the role has live states or stands `among` others as well.
 * - `among`: one of several lists or messages. The others are published, it is
 *   counted as malformed, and a record that is missing from that poll may be in it, so it
 *   stands for a while.
 */
type Passes = Readonly<Record<string, readonly ("cut-row" | "beside" | "among")[]>>;

/**
 * What one slot has to do, written down apart from the descriptor that says
 * so of itself: a slot, a mode or a decoder that goes, comes or changes shows
 * here and nowhere else.
 */
export interface SlotEntry {
  kind: "situations" | "features" | "measurements";
  /** Left out for a slot whose roles are polled as they are. */
  delivery?: Exclude<Delivery, "roles">;
  /** Shipped as an executable alone; elsewhere its reference implementation runs the entry. */
  native?: true;
  /** No feed of the catalogue is approved for collection in this format. */
  candidate?: false;
  /** The whole answer: of a poll, or of one cell. */
  full?: Call;
  /** The publisher's answers where it has nothing to list, by role where there are several. */
  nothing?: Call["payloads"];
  passes?: Passes;
  /**
   * A whole answer with the roles that only describe the lists, where the
   * `full` call has none of them or no use for them.
   */
  described?: Omit<Call, "gives">;
  /** Live states alone, placed through the index of the `full` call. */
  status?: Pick<Call, "payloads" | "gives"> & {
    /** New readings in the status fixture. All others must match the full decode. */
    changes?: readonly Record<string, unknown>[];
  };
  /** The `main` document of the `full` call read as it arrives; it gives the same. */
  stream?: true;
  /** The requests its reader plans, for a slot that has any. */
  planned?: PlannedCall;
}

/** An operation beside the slots, with one body it reads. */
export interface AuxiliaryEntry {
  arguments?: Readonly<Record<string, string | number>>;
  body: Body;
  gives: number;
  /** The catalogue resolver that asks for it. */
  resolver?: string;
}
