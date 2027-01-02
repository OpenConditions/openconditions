import { createHash, type Hash } from "node:crypto";
import { decodeJson, weigh } from "./json.js";
import {
  type ArtifactName,
  type ChildMessage,
  childMessage,
  type Done,
  type InvocationInput,
  type InvocationLimits,
} from "./messages.js";
import { MAX_SHARED_MEMBERS, ProtocolError, WEIGHT } from "./protocol.js";
import type { ResultClass } from "./slots.js";

/** An opaque result of a decode, which the host keeps and sends back by digest. */
export interface OpaqueArtifact {
  digest: string;
  data: Buffer;
}

export interface ExchangeOptions {
  invocation: string;
  /** The inputs the child was told of: it may ask for the held ones and is sent every stream. */
  inputs: readonly InvocationInput[];
  classes: ReadonlySet<ResultClass>;
  limits: InvocationLimits;
  /** The credit the child starts with. */
  windowBytes: number;
}

/** What the host does about a child's message. */
export type ExchangeEvent =
  /** The inputs to send now, by their places and in this order. */
  | { type: "need"; inputs: number[] }
  /** The child took in so many bytes: the host may send as many more. */
  | { type: "credit"; bytes: number }
  | { type: "records"; class: ResultClass; records: Record<string, unknown>[] }
  /** The child's one terminal message. It is no result before the child has `settled`. */
  | { type: "done"; done: Done }
  | { type: "failed"; failed: Extract<ChildMessage, { type: "failed" }> }
  /** The invocation is over on both sides, and the child free for the next one. */
  | { type: "settled" }
  | { type: "none" };

const NONE: ExchangeEvent = { type: "none" };

/**
 * One invocation as its host holds the child to it. Every frame the child sends
 * passes through it in order, the host tells it what it sent itself, and the
 * first step out of turn throws a {@link ProtocolError}. Nothing it passed on
 * is a result until the invocation is `settled`.
 *
 * - `asked`: the child may say what it `need`s, once.
 * - `fed`: the host sends the inputs in the order of the `need`, each to its
 *   `end`. Records and artifacts may come meanwhile.
 * - `ended`: the terminal message came: `done` only once every input was sent
 *   whole, `failed` at any time. The host sends nothing more but `settle`.
 * - `settling`: the host has sent `settle`. The child drops what it was still
 *   being sent and answers `settled`, its last frame of the invocation.
 * - `settled`.
 */
export class Exchange {
  readonly artifacts = new Map<ArtifactName, OpaqueArtifact>();
  readonly #opts: ExchangeOptions;
  #phase: "asked" | "fed" | "ended" | "settling" | "settled" = "asked";
  /** The inputs still to be sent whole, the next one first. */
  #due: number[] = [];
  #seq = 0;
  #credit: number;
  /** What was taken in so far, as the limit counts it. */
  #weight = 0;
  readonly #names = new Set<string>();
  #records = 0;
  readonly #counts = new Map<ResultClass, number>();
  #chunks: Buffer[] = [];
  #chunkBytes = 0;
  #hash: Hash | undefined;

  constructor(opts: ExchangeOptions) {
    this.#opts = opts;
    this.#credit = opts.windowBytes;
  }

  /** Whether the child has sent its one terminal message. */
  get finished(): boolean {
    return this.#phase !== "asked" && this.#phase !== "fed";
  }

  /** The host has sent the `end` of an input, every byte of its body before it. */
  delivered(input: number): void {
    if (this.#due.shift() !== input) {
      throw new ProtocolError("out_of_order", `the end of input ${input} out of its turn`);
    }
  }

  /** The host has sent `settle`, and sends nothing more of this invocation. */
  settle(): void {
    if (this.#phase !== "ended") {
      throw new ProtocolError("unexpected_message", "a settle before the invocation ended");
    }
    this.#phase = "settling";
  }

  /** Lets the child send `bytes` more. */
  grant(bytes: number): void {
    this.#credit += bytes;
  }

  /** One chunk frame: part of the artifact its next `artifact` message closes. */
  chunk(payload: Buffer): void {
    this.#open("a chunk");
    this.#spend(payload.length);
    this.#chunkBytes += payload.length;
    if (this.#chunkBytes > this.#opts.limits.artifactBytes) {
      throw new ProtocolError(
        "limit_exceeded",
        `an artifact exceeds ${this.#opts.limits.artifactBytes} bytes`,
      );
    }
    this.#hash ??= createHash("sha256");
    this.#hash.update(payload);
    // The payload may be a view of a much larger read buffer.
    this.#chunks.push(Buffer.from(payload));
  }

  /**
   * One control frame. What it would take of the host's memory is counted from its
   * bytes, and refused, before anything is made of them.
   */
  accept(payload: Buffer): ExchangeEvent {
    this.#hold(weigh(payload));
    const known = this.#names.size;
    const message = childMessage(decodeJson(payload, this.#names));
    this.#hold((this.#names.size - known) * WEIGHT.name);
    return this.#take(message, payload.length);
  }

  /** Counts what the host is about to hold. */
  #hold(weight: number): void {
    this.#weight += weight;
    const { outputBytes } = this.#opts.limits;
    if (this.#weight > outputBytes) {
      throw new ProtocolError("limit_exceeded", `the answer weighs more than ${outputBytes} bytes`);
    }
  }

  #take(message: ChildMessage, bytes: number): ExchangeEvent {
    if (message.type === "ready") {
      throw new ProtocolError("unexpected_message", "a second handshake");
    }
    if (message.type !== "settled") this.#open(message.type);
    if (message.invocation !== this.#opts.invocation) {
      throw new ProtocolError(
        "wrong_invocation",
        `a ${message.type} of invocation ${message.invocation}, not ${this.#opts.invocation}`,
      );
    }
    switch (message.type) {
      case "settled":
        if (this.#phase !== "settling") {
          throw new ProtocolError("unexpected_message", "settled before it was asked to");
        }
        this.#phase = "settled";
        return { type: "settled" };
      case "need":
        return this.#need(message.digests);
      case "credit":
        return { type: "credit", bytes: message.bytes };
      case "records":
        this.#next(message.seq);
        this.#spend(bytes);
        return this.#batch(message);
      case "artifact":
        this.#next(message.seq);
        this.#close(message.name, message.digest, message.bytes);
        return NONE;
      case "done":
        this.#next(message.seq);
        this.#finish(message);
        return { type: "done", done: message };
      case "failed":
        this.#next(message.seq);
        this.#phase = "ended";
        return { type: "failed", failed: message };
    }
  }

  /** The child's stream ended. */
  end(): void {
    if (this.#phase !== "settled") {
      throw new ProtocolError("missing_terminal", "the child ended before the invocation did");
    }
  }

  #open(what: string): void {
    if (this.finished) {
      throw new ProtocolError("after_terminal", `${what} after the invocation ended`);
    }
  }

  #next(seq: number): void {
    if (seq !== this.#seq) {
      throw new ProtocolError("out_of_order", `result ${seq} where ${this.#seq} was due`);
    }
    this.#seq++;
  }

  #spend(bytes: number): void {
    if (this.#credit <= 0) {
      throw new ProtocolError("over_credit", "the child sent beyond its credit");
    }
    this.#credit -= bytes;
  }

  #need(digests: string[]): ExchangeEvent {
    if (this.#phase !== "asked") throw new ProtocolError("unexpected_message", "a second need");
    this.#phase = "fed";
    if (new Set(digests).size !== digests.length) {
      throw new ProtocolError("invalid_message", "a need names one digest twice");
    }
    const { inputs } = this.#opts;
    const wanted = digests.map((digest) => {
      const at = inputs.findIndex((input) => input.delivery === "held" && input.digest === digest);
      if (at < 0) {
        throw new ProtocolError("invalid_message", `a need of ${digest}, which is no held input`);
      }
      return at;
    });
    const streams = inputs.flatMap(({ delivery }, at) => (delivery === "stream" ? [at] : []));
    this.#due = [...wanted, ...streams];
    return { type: "need", inputs: [...this.#due] };
  }

  #batch(message: Extract<ChildMessage, { type: "records" }>): ExchangeEvent {
    if (this.#chunkBytes > 0) {
      throw new ProtocolError("unexpected_message", "records inside an artifact");
    }
    if (!this.#opts.classes.has(message.class)) {
      throw new ProtocolError("invalid_message", `the slot returns no ${message.class}`);
    }
    const count = message.groups.reduce((sum, { items }) => sum + items.length, 0);
    this.#records += count;
    if (this.#records > this.#opts.limits.records) {
      throw new ProtocolError(
        "limit_exceeded",
        `the decode exceeds ${this.#opts.limits.records} records`,
      );
    }
    const records: Record<string, unknown>[] = [];
    for (const { shared, items } of message.groups) {
      if (shared === undefined) {
        for (const item of items) records.push(item);
        continue;
      }
      const names = Object.keys(shared);
      if (names.length > MAX_SHARED_MEMBERS) {
        throw new ProtocolError(
          "invalid_message",
          `a group shares ${names.length} members, more than ${MAX_SHARED_MEMBERS}`,
        );
      }
      this.#hold(names.length * items.length * WEIGHT.shared);
      for (const item of items) {
        const twice = names.find((name) => Object.hasOwn(item, name));
        if (twice !== undefined) {
          throw new ProtocolError("duplicate_key", `${twice} is shared and named again`);
        }
        records.push({ ...shared, ...item });
      }
    }
    this.#counts.set(message.class, (this.#counts.get(message.class) ?? 0) + count);
    return { type: "records", class: message.class, records };
  }

  #close(name: ArtifactName, digest: string, bytes: number): void {
    if (this.artifacts.has(name)) {
      throw new ProtocolError("unexpected_message", `a second ${name}`);
    }
    if (bytes !== this.#chunkBytes || this.#hash?.digest("hex") !== digest) {
      throw new ProtocolError("digest_mismatch", `the ${name} is not the bytes that arrived`);
    }
    this.artifacts.set(name, { digest, data: Buffer.concat(this.#chunks) });
    this.#chunks = [];
    this.#chunkBytes = 0;
    this.#hash = undefined;
  }

  #finish(done: Done): void {
    if (this.#phase === "asked") {
      throw new ProtocolError("unexpected_message", "a result before its need");
    }
    if (this.#due.length > 0) {
      throw new ProtocolError(
        "incomplete_input",
        `a result before input ${this.#due[0]} was sent whole`,
      );
    }
    if (this.#chunkBytes > 0) {
      throw new ProtocolError("unexpected_message", "a result inside an artifact");
    }
    const classes = new Set([...this.#counts.keys(), ...Object.keys(done.counts)]);
    for (const cls of classes as Set<ResultClass>) {
      if ((this.#counts.get(cls) ?? 0) !== (done.counts[cls] ?? 0)) {
        throw new ProtocolError(
          "count_mismatch",
          `${this.#counts.get(cls) ?? 0} ${cls} arrived of ${done.counts[cls] ?? 0}`,
        );
      }
    }
    if ((done.state !== undefined) !== this.artifacts.has("state")) {
      throw new ProtocolError(
        "invalid_message",
        "a proposed state without its bytes, or the reverse",
      );
    }
    this.#phase = "ended";
  }
}
