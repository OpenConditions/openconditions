import {
  type DecodeMode,
  familyKeySchema,
  type OperationArguments,
  type PlanStep,
  type ServedSlot,
  type SkipCounts,
  slotKeySchema,
} from "@openconditions/importer-contract";
import { accountedDecode } from "./answers.js";
import type { Cell } from "./catalog/cells.js";
import { withoutAddresses } from "./free-text.js";
import type {
  AnsweredRequest,
  FeedPayloads,
  ParseContext,
  ParseOutput,
  StatusIndex,
  StatusOutput,
} from "./parse-output.js";
import type { ReaderFeed } from "./reader-feed.js";
import { drainSkipped, drainUnread } from "./skips.js";

/**
 * Reads one document chunk by chunk, so it is never held whole; `close` throws
 * when it cannot be read whole.
 */
export interface DocumentReader {
  write(chunk: Uint8Array): void;
  close(): ParseOutput;
}

/** Reads one reference document, as text, into the table later decodes join against. */
export interface ReferenceReader {
  write(text: string): void;
  close(): unknown;
}

/**
 * A reader's next step, with what it has to remember for the round after: any
 * structured value, which the host holds for this poll alone and gives back
 * unread. A round is given only the answers since the one before.
 */
export type PlanDecision = PlanStep & { progress?: unknown };

/** What a round of a plan is given beside its answers. */
export interface PlanContext extends ParseContext {
  /** What the previous round carried forward; undefined in the first. */
  progress?: unknown;
}

/**
 * How a reader decodes one slot, by mode. Every function is pure: its result is
 * all it does. `full`, `cell` and `status` account for every body they are
 * handed: see `readList` and `accountFor`.
 */
export interface SlotReader<F extends ReaderFeed = ReaderFeed> {
  /** One poll's payloads as record drafts; throws when a payload cannot be read. */
  full?(feed: F, payloads: FeedPayloads, ctx: ParseContext): ParseOutput;
  /** One grid cell's answer: a source whose answer reaches past the cell's edges keeps what lies inside. */
  cell?(feed: F, payloads: FeedPayloads, ctx: ParseContext & { cell: Cell }): ParseOutput;
  /**
   * The readings the full decode would give the status records of `payloads`
   * (its `status` roles only), placed through the index the last full decode
   * returned; a record the index does not name is rejected. No features, no
   * offers.
   */
  status?(feed: F, payloads: FeedPayloads, ctx: ParseContext, index: StatusIndex): StatusOutput;
  /**
   * The main role's document, too large to buffer. It returns what `full`
   * would, and throws on a truncated or unreadable document so the last good
   * publication stands.
   */
  stream?(feed: F, ctx: ParseContext): DocumentReader;
  /** The slot's reference decoders, by the name its descriptor gives them. */
  reference?: Readonly<Record<string, () => ReferenceReader>>;
  /**
   * The next requests to make, from the answers since the last round: ids of
   * operations the slot's descriptor declares, with their arguments, or the end
   * of them.
   */
  plan?(feed: F, answers: readonly AnsweredRequest[], ctx: PlanContext): PlanDecision;
  /** The versions of the slot's state its decode writes and reads. */
  state?: { version: number; reads: readonly number[] };
}

/**
 * Reads the body of an auxiliary operation as it arrives. The items either
 * function returns go to the host at once, so neither the body nor the items
 * need ever be held whole. `close` throws when the body cannot be read whole,
 * which voids every item before it.
 */
export interface AuxiliaryReader {
  write(chunk: Buffer): readonly object[];
  close(): readonly object[];
}

/** Starts reading one body with the arguments the operation's descriptor declares. */
export type OpenAuxiliary = (args: OperationArguments) => AuxiliaryReader;

/** A reader package: the slots it decodes, and what its decodes left unread. */
export interface Importer {
  /** The domain and the package: `charging/irve`. */
  family: string;
  slots: Readonly<Record<string, SlotReader>>;
  /** Its auxiliary operations, by key: `roads/osm-extract-ways`. */
  auxiliary: Readonly<Record<string, OpenAuxiliary>>;
  /**
   * Reads and clears the skips of a feed. They are counted in the module the
   * readers were built with, which no other copy of it can see.
   */
  drainSkips(feedId: string): SkipCounts;
}

/** One decode, with the entries it left unread stated beside what it read. */
function statingUnread(sourceId: string, decode: () => ParseOutput): ParseOutput {
  // What a decode that failed had noted says nothing of this one.
  drainUnread(sourceId);
  const out = decode();
  const unread = drainUnread(sourceId);
  return unread === undefined ? out : { ...out, unread };
}

/**
 * A slot's decodes, each without the e-mail addresses in its publisher's texts,
 * and refusing a result that leaves a body it was handed out of account. A reader
 * with a plan reads the plan's answers instead, and nothing of its format ends by
 * being absent.
 */
function held<F extends ReaderFeed>(slot: string, reader: SlotReader<F>): SlotReader<F> {
  const { full, cell, status, stream } = reader;
  return {
    ...reader,
    ...(full && {
      full: (feed, payloads, ctx) =>
        withoutAddresses(
          statingUnread(feed.id, () =>
            ctx.answers === undefined
              ? accountedDecode(slot, payloads, () => full(feed, payloads, ctx))
              : full(feed, payloads, ctx),
          ),
        ),
    }),
    ...(cell && {
      cell: (feed, payloads, ctx) =>
        withoutAddresses(accountedDecode(slot, payloads, () => cell(feed, payloads, ctx))),
    }),
    ...(status && {
      status: (feed, payloads, ctx, index) =>
        withoutAddresses(accountedDecode(slot, payloads, () => status(feed, payloads, ctx, index))),
    }),
    ...(stream && {
      stream: (feed, ctx) => {
        drainUnread(feed.id);
        const document = stream(feed, ctx);
        return {
          write: (chunk) => document.write(chunk),
          close: () => {
            const out = document.close();
            const unread = drainUnread(feed.id);
            return withoutAddresses(unread === undefined ? out : { ...out, unread });
          },
        };
      },
    }),
  };
}

/**
 * Binds decode functions to slot keys, and readers to the keys of auxiliary
 * operations. Transport-free: the package reads nothing but what it is handed
 * and reaches nothing. A decode fails unless its reader accounted for every
 * body, so an answer nobody could read never passes for an empty list.
 */
export function defineImporter<F extends ReaderFeed>(definition: {
  family: string;
  slots?: Readonly<Record<string, SlotReader<F>>>;
  auxiliary?: Readonly<Record<string, OpenAuxiliary>>;
}): Importer {
  const { family, slots = {}, auxiliary = {} } = definition;
  familyKeySchema.parse(family);
  for (const [slot, reader] of Object.entries(slots)) {
    slotKeySchema.parse(slot);
    if (Object.keys(reader).length === 0) throw new Error(`${family}: ${slot} binds no decoder`);
  }
  for (const key of Object.keys(auxiliary)) slotKeySchema.parse(key);
  const bound = Object.fromEntries(
    Object.entries(slots).map(([slot, reader]) => [slot, held(slot, reader)]),
  );
  // A domain's readers take its own feed type, whose extra fields its feed shape checked.
  return { family, slots: bound as Importer["slots"], auxiliary, drainSkips: drainSkipped };
}

const READER_MODES = ["full", "status", "cell", "stream"] as const satisfies readonly DecodeMode[];

/** What an importer serves, as its handshake and the artifact index state it. */
export function servedSlots(importer: Importer): ServedSlot[] {
  return Object.entries(importer.slots)
    .map(([slot, reader]) => {
      const decoders = Object.keys(reader.reference ?? {}).sort();
      return {
        slot,
        modes: [
          ...READER_MODES.filter((mode) => reader[mode] !== undefined),
          ...(decoders.length > 0 ? (["reference"] as const) : []),
        ],
        decoders,
        plan: reader.plan !== undefined,
        ...(reader.state
          ? { state: { version: reader.state.version, reads: [...reader.state.reads] } }
          : {}),
      };
    })
    .sort((a, b) => a.slot.localeCompare(b.slot));
}

/** An auxiliary operation that needs its body whole. */
export function wholeBody(
  read: (body: Buffer, args: OperationArguments) => readonly object[],
): OpenAuxiliary {
  return (args) => {
    const parts: Buffer[] = [];
    return {
      write: (chunk) => {
        parts.push(chunk);
        return [];
      },
      close: () => read(Buffer.concat(parts), args),
    };
  };
}

/** A reference decoder that needs its document whole. */
export function wholeText(parse: (text: string) => unknown): () => ReferenceReader {
  return () => {
    const parts: string[] = [];
    return { write: (text) => void parts.push(text), close: () => parse(parts.join("")) };
  };
}
