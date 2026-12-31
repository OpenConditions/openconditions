import type { Importer, SlotReader } from "../../define-importer.js";
import type { ReaderFeed } from "../../reader-feed.js";

/** One slot's decoders as a test calls them, in process and without a runner. */
export interface TestReader<F extends ReaderFeed> {
  /** The full decode, or the cell's for a slot read by cell only. */
  parse: NonNullable<SlotReader<F>["full"]>;
  parseStatus?: NonNullable<SlotReader<F>["status"]>;
  stream?: NonNullable<SlotReader<F>["stream"]>;
  reference: NonNullable<SlotReader<F>["reference"]>;
}

/** The slots of a domain's importers by format; throws when two importers bind one. */
export function readersOf<F extends ReaderFeed>(
  importers: readonly Importer[],
): Readonly<Record<string, TestReader<F>>> {
  const readers = new Map<string, TestReader<F>>();
  for (const { family, slots } of importers) {
    for (const [slot, reader] of Object.entries(slots) as [string, SlotReader<F>][]) {
      const format = slot.slice(slot.indexOf("/") + 1);
      if (readers.has(format)) throw new Error(`${family}: ${slot} is bound by another importer`);
      const parse = reader.full ?? (reader.cell as TestReader<F>["parse"] | undefined);
      if (parse === undefined)
        throw new Error(`${family}: ${slot} has no decode of a whole answer`);
      readers.set(format, {
        parse,
        reference: reader.reference ?? {},
        ...(reader.status ? { parseStatus: reader.status } : {}),
        ...(reader.stream ? { stream: reader.stream } : {}),
      });
    }
  }
  return Object.fromEntries(readers);
}
