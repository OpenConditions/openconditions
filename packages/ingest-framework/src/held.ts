import { promisify } from "node:util";
import { constants, gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** A payload kept between polls larger than this is kept gzipped. */
export const HOLD_GZIP_BYTES = 1024 * 1024;

/**
 * Output chunk of a gunzip: zlib's 16 KiB default makes a large payload
 * thousands of round trips through the thread pool, several times slower.
 */
export const GUNZIP_CHUNK_BYTES = 1024 * 1024;

/** A payload kept between polls, optionally compressed until a parse needs it. */
export interface HeldPayload {
  readonly data: Buffer;
  readonly gzipped: boolean;
  /** The payload's own size, as fetched. */
  readonly bytes: number;
}

/** The gzip bytes a payload arrived as, by its decoded buffer. */
const arrivedGzipped = new WeakMap<Buffer, Buffer>();

/**
 * Notes that `decoded` arrived as the gzip bytes `gzip`, so holding it keeps
 * those instead of compressing it again. Returns `decoded`.
 */
export function decodedFromGzip(decoded: Buffer, gzip: Buffer): Buffer {
  arrivedGzipped.set(decoded, gzip);
  return decoded;
}

/**
 * Keeps `buffer`, gzipped when large: as the gzip it arrived as, else
 * compressed off the event loop.
 */
export async function holdPayload(buffer: Buffer): Promise<HeldPayload> {
  if (buffer.length <= HOLD_GZIP_BYTES) {
    return { data: buffer, gzipped: false, bytes: buffer.length };
  }
  return compressed(buffer);
}

async function compressed(buffer: Buffer): Promise<HeldPayload> {
  const data =
    arrivedGzipped.get(buffer) ?? (await gzipAsync(buffer, { level: constants.Z_BEST_SPEED }));
  return { data, gzipped: true, bytes: buffer.length };
}

/**
 * A single role can span hundreds of pages below the usual 1 MiB threshold.
 * Try one extra page at a time, stopping if gzip fails to halve its backing
 * storage. Cap the extra work per walk and leave small responses alone.
 */
export async function holdPages(
  pages: readonly Buffer[],
  signal?: AbortSignal,
): Promise<HeldPayload[]> {
  signal?.throwIfAborted();
  const held = await Promise.all(pages.map(holdPayload));
  if (heldBytes(held) >= 8 * 1024 * 1024) {
    let remaining = 64 * 1024 * 1024;
    for (const [i, page] of held.entries()) {
      if (page.gzipped || page.bytes < 64 * 1024) continue;
      if (page.bytes > remaining) break;
      signal?.throwIfAborted();
      const candidate = await compressed(page.data);
      if (candidate.data.length > page.bytes / 2) break;
      // zlib can return a short view into a much larger output allocation.
      if (candidate.data.buffer.byteLength > candidate.data.length) {
        const data = Buffer.alloc(candidate.data.length);
        candidate.data.copy(data);
        held[i] = { ...candidate, data };
      } else {
        held[i] = candidate;
      }
      remaining -= page.bytes;
    }
  }
  signal?.throwIfAborted();
  return held;
}

/** The payload as fetched. */
export async function heldBuffer(held: HeldPayload): Promise<Buffer> {
  if (!held.gzipped) return held.data;
  // A short result keeps the entire output chunk alive while the parser runs.
  const chunkSize = Math.min(GUNZIP_CHUNK_BYTES, Math.max(64 * 1024, held.bytes));
  return gunzipAsync(held.data, { chunkSize });
}

/** Every payload as fetched, in order. */
export async function heldBuffers(held: readonly HeldPayload[]): Promise<Buffer[]> {
  if (!held.some((p) => p.gzipped && p.bytes <= HOLD_GZIP_BYTES)) {
    return Promise.all(held.map(heldBuffer));
  }
  // Avoid opening an inflater for every page at once.
  const buffers: Buffer[] = [];
  for (let i = 0; i < held.length; i += 2) {
    buffers.push(...(await Promise.all(held.slice(i, i + 2).map(heldBuffer))));
  }
  return buffers;
}

/** The bytes the payloads take as fetched. */
export function heldBytes(held: readonly HeldPayload[]): number {
  return held.reduce((sum, h) => sum + h.bytes, 0);
}
