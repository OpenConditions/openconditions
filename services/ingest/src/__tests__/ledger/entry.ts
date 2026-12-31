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

/**
 * What one slot has to do, written down apart from the descriptor that says
 * so of itself: a slot, a mode or a decoder that goes, comes or changes shows
 * here and nowhere else.
 */
export interface SlotEntry {
  kind: "situations" | "features" | "measurements";
  /** Left out for a slot whose roles are polled as they are. */
  delivery?: Exclude<Delivery, "roles">;
  /** No feed of the catalogue is approved for collection in this format. */
  candidate?: false;
  /** The whole answer: of a poll, or of one cell. */
  full?: Call;
  /** Live states alone, placed through the index of the `full` call. */
  status?: Pick<Call, "payloads" | "gives">;
  /** The `main` document of the `full` call read as it arrives; it gives the same. */
  stream?: true;
  /** The task that owns the slot's conversion, and what it still has to enter here. */
  pending?: string;
}

/** An operation beside the slots, with one body it reads. */
export interface AuxiliaryEntry {
  arguments?: Readonly<Record<string, string | number>>;
  body: Body;
  gives: number;
  /** The catalogue resolver that asks for it. */
  resolver?: string;
}
