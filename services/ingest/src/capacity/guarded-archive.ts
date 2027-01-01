import type { RawArchive } from "../raw/archive.js";
import type { StorageGuard } from "./guard.js";

/**
 * A raw archive that keeps files only while there is room for what nobody would
 * miss. Filling up in the middle of a stream drops that file, never the poll it
 * came with.
 */
export function guardedArchive(archive: RawArchive, guard: StorageGuard): RawArchive {
  const stopped = new WeakSet<object>();
  return {
    async capture(meta, body, digest) {
      if (guard.holds("capture") !== undefined) return;
      await archive.capture(meta, body, digest);
      guard.wrote("raw", body.length);
    },
    async writer(meta) {
      if (guard.holds("capture") !== undefined) return undefined;
      const writer = await archive.writer(meta);
      if (writer === undefined) return undefined;
      const write = writer.write.bind(writer);
      writer.write = (chunk) => {
        if (stopped.has(writer)) return;
        guard.wrote("raw", chunk.length);
        // What is missing from here on makes the file worthless: it is aborted at its end.
        if (guard.holds("capture") !== undefined) stopped.add(writer);
        else write(chunk);
      };
      return writer;
    },
    finish: (meta, writer, digest) =>
      archive.finish(meta, writer, stopped.has(writer) ? undefined : digest),
  };
}
