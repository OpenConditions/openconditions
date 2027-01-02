import { maxFeedBytes, type RawPayloadWriter } from "@openconditions/ingest-framework";
import type { RawArchive } from "../raw/archive.js";
import { NoRoom, type StorageGuard } from "./guard.js";
import type { Allocation } from "./reservations.js";

// Allow for an incompressible frame and the last filesystem block.
const BLOCK = 4096;
const diskBytes = (length: number) => BLOCK + 2 * length;

/** Optional capture yields first. Reserve the entire file before opening it. */
export function guardedArchive(archive: RawArchive, guard: StorageGuard): RawArchive {
  const streams = new WeakMap<RawPayloadWriter, { allocation: Allocation; left: number }>();
  const claim = async (bytes: number) => {
    if (guard.holds("capture") !== undefined || bytes > guard.captureRoom()) return;
    try {
      return await guard.admit("capture", "raw", bytes);
    } catch (error) {
      if (!(error instanceof NoRoom)) throw error;
      return undefined;
    }
  };
  return {
    async capture(meta, body, digest) {
      const allocation = await claim(diskBytes(body.length));
      if (!allocation) return;
      try {
        await archive.capture(meta, body, digest);
      } finally {
        await allocation.release();
      }
    },
    async writer(meta) {
      const cap = Math.min(maxFeedBytes(), Math.floor((guard.captureRoom() - BLOCK) / 2));
      if (cap <= 0) return;
      const allocation = await claim(diskBytes(cap));
      if (!allocation) return;
      let opened = false;
      try {
        const writer = await archive.writer(meta);
        if (!writer) return undefined;
        const write = writer.write.bind(writer);
        const stream = { allocation, left: cap };
        streams.set(writer, stream);
        writer.write = (chunk) => {
          if (stream.left < 0) return;
          stream.left -= chunk.length;
          if (guard.holds("capture") !== undefined) stream.left = -1;
          if (stream.left >= 0) return write(chunk);
        };
        opened = true;
        return writer;
      } finally {
        if (!opened) await allocation.release();
      }
    },
    async finish(meta, writer, digest) {
      const stream = streams.get(writer);
      if (!stream) return;
      streams.delete(writer);
      try {
        await archive.finish(
          meta,
          writer,
          stream.left < 0 || guard.holds("capture") ? undefined : digest,
        );
      } finally {
        await stream.allocation.release();
      }
    },
  };
}
