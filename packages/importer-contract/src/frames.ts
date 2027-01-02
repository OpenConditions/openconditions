import { MAX_CHUNK_BYTES, MAX_CONTROL_BYTES, ProtocolError } from "./protocol.js";

/** A JSON control message. */
export const CONTROL_FRAME = 1;
/** Raw bytes of the body being sent. */
export const CHUNK_FRAME = 2;

export type FrameKind = typeof CONTROL_FRAME | typeof CHUNK_FRAME;

/** The payload's length as a big-endian u32, not counting the header, then the kind. */
export const FRAME_HEADER_BYTES = 5;

export interface Frame {
  kind: FrameKind;
  payload: Buffer;
}

/** Refuses a header no frame may have; `length` is trusted for nothing before this. */
function checkHeader(kind: number, length: number): asserts kind is FrameKind {
  if (kind !== CONTROL_FRAME && kind !== CHUNK_FRAME) {
    throw new ProtocolError("unknown_frame_kind", `frame kind ${kind} is unknown`);
  }
  if (length === 0) throw new ProtocolError("empty_frame", "a frame carries at least one byte");
  const limit = kind === CONTROL_FRAME ? MAX_CONTROL_BYTES : MAX_CHUNK_BYTES;
  if (length > limit) {
    throw new ProtocolError("oversized_frame", `a frame of ${length} bytes exceeds ${limit}`);
  }
}

/** The header of a frame of `length` payload bytes, sent before the payload itself. */
export function frameHeader(kind: FrameKind, length: number): Buffer {
  checkHeader(kind, length);
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32BE(length, 0);
  header.writeUInt8(kind, 4);
  return header;
}

/** Splits a byte stream into frames, however its chunks fall. */
export class FrameDecoder {
  readonly #header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  #headerBytes = 0;
  #frame: Frame | undefined;
  #payloadBytes = 0;

  /** The frames `chunk` completes, in order. Their payloads may share its memory. */
  push(chunk: Buffer): Frame[] {
    const frames: Frame[] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.#frame === undefined) {
        const taken = chunk.copy(this.#header, this.#headerBytes, at);
        this.#headerBytes += taken;
        at += taken;
        if (this.#headerBytes < FRAME_HEADER_BYTES) break;
        const length = this.#header.readUInt32BE(0);
        const kind = this.#header.readUInt8(4);
        checkHeader(kind, length);
        this.#headerBytes = 0;
        if (chunk.length - at >= length) {
          frames.push({ kind, payload: chunk.subarray(at, at + length) });
          at += length;
          continue;
        }
        this.#frame = { kind, payload: Buffer.allocUnsafeSlow(length) };
        this.#payloadBytes = 0;
      }
      const taken = chunk.copy(this.#frame.payload, this.#payloadBytes, at);
      this.#payloadBytes += taken;
      at += taken;
      if (this.#payloadBytes === this.#frame.payload.length) {
        frames.push(this.#frame);
        this.#frame = undefined;
      }
    }
    return frames;
  }

  /** Whether the bytes so far end inside a frame. */
  get midFrame(): boolean {
    return this.#frame !== undefined || this.#headerBytes > 0;
  }

  /** The stream ended: throws when it did so inside a frame. */
  end(): void {
    if (this.midFrame) {
      throw new ProtocolError("truncated_frame", "the stream ended inside a frame");
    }
  }
}
