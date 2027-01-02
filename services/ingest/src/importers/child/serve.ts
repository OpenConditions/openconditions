import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deserialize, getHeapStatistics, serialize } from "node:v8";
import { constants, gunzip, gzipSync } from "node:zlib";
import {
  type ArtifactName,
  CHUNK_FRAME,
  CONTROL_FRAME,
  capabilitiesOf,
  decodeJson,
  encodeJson,
  type FailureStage,
  type Frame,
  FrameDecoder,
  type FrameKind,
  frameHeader,
  type HostMessage,
  hostMessage,
  InputBudget,
  InputExceeded,
  type InvocationInput,
  type Invoke,
  MAX_CHUNK_BYTES,
  type OutputFacts,
  PROTOCOL_VERSION,
  ProtocolError,
  type ProtocolErrorCode,
  type RecordClass,
  type ResultClass,
  type SnapshotInspection,
} from "@openconditions/importer-contract";
import {
  type AnsweredRequest,
  type DecodedRecords,
  GUNZIP_CHUNK_BYTES,
  type Importer,
  type ParseContext,
  type ParseOutput,
  type ReaderFeed,
  type SlotReader,
  type StatusIndex,
  servedSlots,
} from "@openconditions/ingest-framework/importer";
import { batches, recordsText } from "./batches.js";
import { inflated } from "./inflate.js";
import { inspectSnapshotCompleteness } from "./snapshot-inspection.js";

const gunzipAsync = promisify(gunzip);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

type AuxiliaryInvoke = Extract<Invoke, { operation: "auxiliary" }>;
type SlotInvoke = Exclude<Invoke, AuxiliaryInvoke>;

/** A body the reader was sent could not be read, as opposed to made records of. */
class InputError extends Error {}

/** The host itself broke the protocol: no answer of this process means anything to it any more. */
class HostBreach extends ProtocolError {}

const breach = (what: string, code: ProtocolErrorCode = "unexpected_message") =>
  new HostBreach(code, what);

/** Any failure of `read` as an {@link InputError}. */
async function asInput<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw err instanceof HostBreach ? err : new InputError(messageOf(err));
  }
}

/**
 * A table or index in the form the host keeps for this same artifact. Only
 * the artifact that wrote it reads it back, so its format is no contract.
 */
const compile = (value: unknown): Buffer =>
  gzipSync(serialize(value), { level: constants.Z_BEST_SPEED });

/** What the child has decoded of compiled inputs, by digest, the least recently used first. */
class DecodedCache {
  readonly #held = new Map<string, { value: unknown; bytes: number }>();
  #bytes = 0;
  /** In serialized bytes: a decoded table takes a few times as much of the heap. */
  readonly #limit = getHeapStatistics().heap_size_limit / 8;

  has(digest: string): boolean {
    return this.#held.has(digest);
  }

  get(digest: string): { value: unknown; bytes: number } | undefined {
    const entry = this.#held.get(digest);
    if (entry === undefined) return undefined;
    this.#held.delete(digest);
    this.#held.set(digest, entry);
    return entry;
  }

  set(digest: string, value: unknown, bytes: number): void {
    this.#held.set(digest, { value, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#held) {
      if (this.#bytes <= this.#limit || oldest === digest) return;
      this.#held.delete(oldest);
      this.#bytes -= entry.bytes;
    }
  }
}

/** Frames in both directions, with the credit each is sent under. */
class Channel {
  readonly #input: AsyncIterator<Buffer>;
  readonly #output: Writable;
  readonly #decoder = new FrameDecoder();
  #frames: Frame[] = [];
  /** What arrived while a result waited for credit, bounded by the window the host sends in. */
  #held: (HostMessage | Buffer)[] = [];
  /** What this side may still send. */
  #credit = 0;
  /** Input bytes taken in and not yet given back as credit. */
  #taken = 0;
  #window = 0;
  invocation = "";
  seq = 0;

  constructor(input: Readable, output: Writable) {
    this.#input = input[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    this.#output = output;
  }

  /** The next frame as a message or a chunk; undefined once the host has gone. */
  async next(): Promise<HostMessage | Buffer | undefined> {
    return this.#held.shift() ?? this.#read();
  }

  async #read(): Promise<HostMessage | Buffer | undefined> {
    try {
      while (this.#frames.length === 0) {
        const { done, value } = await this.#input.next();
        if (done) {
          this.#decoder.end();
          return undefined;
        }
        this.#frames = this.#decoder.push(value);
      }
      const { kind, payload } = this.#frames.shift() as Frame;
      return kind === CHUNK_FRAME ? payload : hostMessage(decodeJson(payload));
    } catch (err) {
      throw err instanceof ProtocolError ? breach(err.message, err.code) : err;
    }
  }

  /** Starts an invocation with full credit on both sides. */
  open(invocation: string, windowBytes: number): void {
    this.invocation = invocation;
    this.seq = 0;
    this.#credit = windowBytes;
    this.#window = windowBytes;
    this.#taken = 0;
  }

  /** The chunks of one input up to its `end`, their length and digest checked. */
  async *body(
    input: InvocationInput,
    index: number,
    budget: Pick<InputBudget, "sent">,
  ): AsyncGenerator<Buffer> {
    const hash = createHash("sha256");
    let bytes = 0;
    for (;;) {
      const frame = await this.next();
      if (frame === undefined) throw breach("the host went away during a body", "truncated_frame");
      if (Buffer.isBuffer(frame)) {
        bytes += frame.length;
        // A held body was counted whole beforehand, and may not turn out to be more.
        if (input.delivery === "stream") budget.sent(frame.length);
        else if (bytes > input.bytes) break;
        hash.update(frame);
        yield frame;
        this.#taken += frame.length;
        if (this.#taken >= this.#window / 2) {
          await this.message({ type: "credit", invocation: this.invocation, bytes: this.#taken });
          this.#taken = 0;
        }
        continue;
      }
      if (frame.type === "credit") {
        this.#credit += frame.bytes;
        continue;
      }
      if (frame.type !== "end") throw breach(`a ${frame.type} where input ${index} was due`);
      if (frame.input !== index || frame.invocation !== this.invocation) {
        throw breach(`the end of input ${frame.input} where ${index} was due`, "out_of_order");
      }
      const digest = hash.digest("hex");
      const named = input.delivery === "held" ? input : frame;
      if (frame.bytes !== bytes || named.bytes !== bytes || named.digest !== digest) break;
      return;
    }
    throw new Error(`input ${index} is not the bytes the host names`);
  }

  /**
   * Ends the invocation its terminal message was sent of: drops what the host
   * was still sending up to its `settle`, and answers that. False once the
   * host has gone.
   */
  async settle(): Promise<boolean> {
    for (;;) {
      const frame = await this.next();
      if (frame === undefined) return false;
      if (Buffer.isBuffer(frame)) continue;
      const { type } = frame;
      if (type === "hello" || type === "invoke" || frame.invocation !== this.invocation) {
        throw breach(`a ${type} where the end of invocation ${this.invocation} was due`);
      }
      if (type !== "settle") continue;
      await this.message({ type: "settled", invocation: this.invocation });
      return true;
    }
  }

  message(value: unknown): Promise<void> {
    return this.#write(CONTROL_FRAME, encodeJson(value));
  }

  /**
   * A frame that counts against the credit: waits until the host has granted
   * some. A body may still be arriving, so what else comes is kept for it.
   */
  async credited(kind: FrameKind, payload: Buffer): Promise<void> {
    while (this.#credit <= 0) {
      const frame = await this.#read();
      if (frame === undefined) throw breach("the host went away during a result");
      if (!Buffer.isBuffer(frame) && frame.type === "credit") this.#credit += frame.bytes;
      else this.#held.push(frame);
    }
    this.#credit -= payload.length;
    await this.#write(kind, payload);
  }

  /**
   * Resolves once the bytes are written, so nothing piles up behind a slow
   * host. A payload no frame can carry is refused with nothing written.
   */
  async #write(kind: FrameKind, payload: Buffer): Promise<void> {
    const header = frameHeader(kind, payload.length);
    await new Promise<void>((resolve, reject) => {
      this.#output.cork();
      this.#output.write(header);
      this.#output.write(payload, (err) => (err ? reject(err) : resolve()));
      this.#output.uncork();
    });
  }
}

/** One invocation's bodies, read as its mode needs them. */
class Inputs {
  readonly #channel: Channel;
  readonly #cache: DecodedCache;
  readonly #invoke: Invoke;
  readonly #budget: InputBudget;
  /** The held bodies by digest, and how many inputs still read each. */
  readonly #bodies = new Map<string, { data: Buffer; uses: number }>();

  constructor(channel: Channel, cache: DecodedCache, invoke: Invoke) {
    this.#channel = channel;
    this.#cache = cache;
    this.#invoke = invoke;
    this.#budget = new InputBudget(invoke.inputs, invoke.limits);
  }

  /**
   * Asks for the held bodies the child lacks and reads them. With `read`, the
   * first payload is left for last and handed to it as it arrives.
   */
  async receive(read?: (chunks: AsyncIterable<Buffer>) => Promise<void>): Promise<void> {
    const { inputs, invocation } = this.#invoke;
    const main = read === undefined ? -1 : inputs.findIndex(({ use }) => use === "payload");
    /** The first input of each body still to come, by digest. */
    const wanted = new Map<string, number>();
    for (const [index, input] of inputs.entries()) {
      if (input.delivery === "stream" || index === main) continue;
      // The rounds of a plan and the decode after them all read the same state.
      const kept = ["reference", "status-index", "state"].includes(input.use);
      if (kept && this.#cache.has(input.digest)) continue;
      const body = this.#bodies.get(input.digest);
      if (body !== undefined) body.uses++;
      else {
        this.#bodies.set(input.digest, { data: Buffer.alloc(0), uses: 1 });
        wanted.set(input.digest, index);
      }
    }
    const last = inputs[main];
    await this.#channel.message({
      type: "need",
      invocation,
      digests: [...wanted.keys(), ...(last?.delivery === "held" ? [last.digest] : [])],
    });
    for (const [digest, index] of wanted) {
      const input = inputs[index] as InvocationInput;
      const chunks: Buffer[] = [];
      for await (const chunk of this.#channel.body(input, index, this.#budget)) {
        chunks.push(chunk);
      }
      const body = this.#bodies.get(digest);
      if (body !== undefined) body.data = Buffer.concat(chunks);
    }
    if (read === undefined) return;
    if (last === undefined) throw new Error("no document to read");
    const chunks = this.#channel.body(last, main, this.#budget);
    let whole = false;
    const counted = async function* (this: Inputs): AsyncGenerator<Buffer> {
      for await (const chunk of last.encoding === "gzip" ? inflated(chunks) : chunks) {
        this.#budget.decoded(main, chunk.length);
        yield chunk;
      }
      whole = true;
    };
    await read(counted.call(this));
    // No answer may rest on part of a document: the host would refuse it too.
    if (!whole) throw new Error("the document was not read to its end");
  }

  /** The inputs of one use, with their places. */
  of(use: InvocationInput["use"]): { input: InvocationInput; index: number }[] {
    return [...this.#invoke.inputs.entries()].flatMap(([index, input]) =>
      input.use === use ? [{ input, index }] : [],
    );
  }

  /** A held body with its encoding undone. */
  async body(index: number): Promise<Buffer> {
    const input = this.#invoke.inputs[index];
    const held = input?.delivery === "held" ? this.#bodies.get(input.digest) : undefined;
    if (input?.delivery !== "held" || held === undefined) throw new Error(`no body ${index}`);
    if (--held.uses === 0) this.#bodies.delete(input.digest);
    const decoded =
      input.encoding === "gzip"
        ? await gunzipAsync(held.data, {
            // A short result keeps the entire output chunk alive while the reader runs.
            chunkSize: Math.min(GUNZIP_CHUNK_BYTES, Math.max(64 * 1024, input.decodedBytes ?? 0)),
            maxOutputLength: Math.max(1, this.#budget.room(index)),
          })
        : held.data;
    this.#budget.decoded(index, decoded.length);
    return decoded;
  }

  /** A compiled table or index: the one decoded before, or this invocation's bytes. */
  compiled(at: { input: InvocationInput; index: number }): Promise<unknown> {
    return this.#kept(at, deserialize);
  }

  /** The slot's state, as the host stores it. */
  state(at: { input: InvocationInput; index: number }): Promise<Buffer> {
    return this.#kept(at, (bytes) => bytes);
  }

  async #kept<T>(
    { input, index }: { input: InvocationInput; index: number },
    read: (bytes: Buffer) => T,
  ): Promise<T> {
    if (input.delivery !== "held") throw new Error("an input kept between invocations is held");
    const kept = this.#cache.get(input.digest);
    if (kept !== undefined) {
      // It takes as much as where it is decoded anew.
      this.#budget.decoded(index, kept.bytes);
      return kept.value as T;
    }
    const bytes = await this.body(index);
    const value = read(bytes);
    this.#cache.set(input.digest, value, bytes.length);
    return value;
  }
}

/** How many items an auxiliary operation gathers before they are sent on. */
const ITEMS_PER_SEND = 1000;

/** What a decode gives back besides its records. */
interface Result {
  records: Partial<Record<RecordClass, Record<string, unknown>[]>>;
  facts: OutputFacts;
  inspection?: SnapshotInspection;
  artifact?: { name: ArtifactName; data: Buffer };
  state?: { version: number; data: Buffer; base?: string };
}

/** A decode's records by class, and the rest of its output as facts. */
function split(output: DecodedRecords): Pick<Result, "records" | "facts"> {
  const { situations, features, observations, offers, observationRevisions, ...facts } = output;
  return {
    records: {
      situations,
      features,
      observations,
      offers,
      revisions: (observationRevisions ?? []) as unknown as Record<string, unknown>[],
    },
    facts,
  };
}

/** Serves an importer's slots over the protocol until the host goes away. */
class Service {
  readonly #importer: Importer;
  readonly #channel: Channel;
  readonly #cache = new DecodedCache();
  /** Reference roles whose table lacks something this invocation's payload names. */
  #outdated = new Set<string>();

  constructor(importer: Importer, channel: Channel) {
    this.#importer = importer;
    this.#channel = channel;
  }

  async run(artifact: string): Promise<void> {
    const hello = await this.#channel.next();
    if (hello === undefined) return;
    if (Buffer.isBuffer(hello) || hello.type !== "hello") throw breach("a handshake was due");
    if (hello.artifact !== artifact) throw breach("the host expects another artifact");
    const slots = servedSlots(this.#importer);
    const auxiliary = Object.keys(this.#importer.auxiliary).sort();
    await this.#channel.message({
      type: "ready",
      protocol: PROTOCOL_VERSION,
      artifact,
      capabilities: capabilitiesOf(slots, auxiliary),
      slots,
      ...(auxiliary.length > 0 ? { auxiliary } : {}),
    });
    for (;;) {
      const frame = await this.#channel.next();
      if (frame === undefined) return;
      if (Buffer.isBuffer(frame) || frame.type !== "invoke") {
        const what = Buffer.isBuffer(frame) ? "chunk" : frame.type;
        throw breach(`a ${what} where an invocation was due`);
      }
      this.#channel.open(frame.invocation, hello.limits.windowBytes);
      this.#outdated = new Set();
      if (frame.operation === "auxiliary") await this.#auxiliary(frame);
      else await this.#invoke(frame);
      if (!(await this.#channel.settle())) return;
    }
  }

  /** Sends the items of a body on as they are read, while the rest of it arrives. */
  async #auxiliary(invoke: AuxiliaryInvoke): Promise<void> {
    const channel = this.#channel;
    const counts: Partial<Record<ResultClass, number>> = {};
    try {
      const open = Object.hasOwn(this.#importer.auxiliary, invoke.auxiliary)
        ? this.#importer.auxiliary[invoke.auxiliary]
        : undefined;
      if (open === undefined)
        throw new Error(`${this.#importer.family} has no ${invoke.auxiliary}`);
      const reader = open(invoke.arguments);
      let items: Record<string, unknown>[] = [];
      const take = async (more: readonly object[], least: number) => {
        for (const item of more) items.push(item as Record<string, unknown>);
        if (items.length < least) return;
        await this.#sendRecords("items", items, counts);
        items = [];
      };
      const inputs = new Inputs(channel, this.#cache, invoke);
      await inputs.receive(async (chunks) => {
        for await (const chunk of chunks) await take(reader.write(chunk), ITEMS_PER_SEND);
      });
      await take(reader.close(), 1);
      await channel.message({
        type: "done",
        invocation: invoke.invocation,
        seq: channel.seq,
        facts: {},
        counts,
        skips: {},
      });
    } catch (err) {
      await this.#fail(err);
    }
  }

  async #fail(err: unknown): Promise<void> {
    if (err instanceof HostBreach) throw err;
    const unread = err instanceof InputError || err instanceof InputExceeded;
    const stage: FailureStage = unread ? "input" : "decode";
    await this.#channel.message({
      type: "failed",
      invocation: this.#channel.invocation,
      seq: this.#channel.seq,
      stage,
      message: messageOf(err).slice(0, 4096),
      ...(this.#outdated.size > 0 ? { referenceOutdated: [...this.#outdated] } : {}),
    });
  }

  async #invoke(invoke: SlotInvoke): Promise<void> {
    const feed = invoke.feed as unknown as ReaderFeed;
    const { invocation } = invoke;
    this.#importer.drainSkips(feed.id);
    try {
      const reader = this.#importer.slots[invoke.slot];
      if (reader === undefined) throw new Error(`${this.#importer.family} has no ${invoke.slot}`);
      if (invoke.operation === "plan") {
        await this.#plan(invoke, reader, feed);
        return;
      }
      const result = await this.#decode(invoke, reader, feed);
      await this.#send(invocation, result, () => this.#importer.drainSkips(feed.id));
    } catch (err) {
      await this.#fail(err);
    } finally {
      this.#importer.drainSkips(feed.id);
    }
  }

  async #plan(
    invoke: Extract<Invoke, { operation: "plan" }>,
    reader: SlotReader,
    feed: ReaderFeed,
  ): Promise<void> {
    if (reader.plan === undefined) throw new Error(`${invoke.slot} has no plan`);
    const inputs = new Inputs(this.#channel, this.#cache, invoke);
    await asInput(() => inputs.receive());
    const ctx = await this.#context(invoke, inputs);
    const answers: AnsweredRequest[] = [];
    for (const receipt of invoke.receipts) {
      const body = receipt.input === undefined ? undefined : await inputs.body(receipt.input);
      answers.push(body === undefined ? receipt : { ...receipt, body });
    }
    const [carried] = inputs.of("progress");
    const held = carried && (await inputs.body(carried.index));
    const { progress, ...plan } = reader.plan(feed, answers, {
      ...ctx,
      ...(held ? { progress: deserialize(held) } : {}),
    });
    if (progress !== undefined) await this.#sendArtifact("progress", serialize(progress));
    await this.#channel.message({
      type: "done",
      invocation: invoke.invocation,
      seq: this.#channel.seq,
      facts: {},
      counts: {},
      skips: this.#importer.drainSkips(feed.id),
      plan,
    });
  }

  async #context(invoke: SlotInvoke, inputs: Inputs): Promise<ParseContext> {
    const reference: Record<string, unknown> = {};
    const [state] = inputs.of("state");
    await asInput(async () => {
      for (const table of inputs.of("reference")) {
        reference[table.input.role] = await inputs.compiled(table);
      }
    });
    return {
      ...invoke.facts,
      reference,
      referenceOutdated: (role) => void this.#outdated.add(role),
      ...(state !== undefined && invoke.state !== undefined
        ? {
            state: {
              version: invoke.state.version,
              asOf: invoke.state.asOf,
              data: await inputs.state(state),
            },
          }
        : {}),
    };
  }

  async #decode(
    invoke: Extract<Invoke, { operation: "decode" }>,
    reader: SlotReader,
    feed: ReaderFeed,
  ): Promise<Result> {
    const { mode, slot } = invoke;
    const inputs = new Inputs(this.#channel, this.#cache, invoke);
    const unserved = () => new Error(`${slot} has no ${mode} decode`);

    if (mode === "reference") {
      const open = reader.reference?.[invoke.decoder ?? ""];
      if (open === undefined) throw new Error(`${slot} has no decoder ${invoke.decoder}`);
      const table = open();
      const text = new TextDecoder("utf-8");
      await asInput(() =>
        inputs.receive(async (chunks) => {
          for await (const chunk of chunks) table.write(text.decode(chunk, { stream: true }));
          const tail = text.decode();
          if (tail !== "") table.write(tail);
        }),
      );
      const read = table.close();
      // It would take the place of the one before it and leave every reading without its station.
      if (read instanceof Map && read.size === 0) throw new Error("the reference holds no site");
      return {
        records: {},
        facts: {},
        artifact: { name: "reference", data: compile(read) },
      };
    }

    if (mode === "stream") {
      const { stream } = reader;
      if (stream === undefined) throw unserved();
      let document: ReturnType<typeof stream> | undefined;
      let refused: unknown;
      await asInput(() =>
        inputs.receive(async (chunks) => {
          try {
            document = stream(feed, await this.#context(invoke, inputs));
          } catch (err) {
            refused = err;
            throw err;
          }
          for await (const chunk of chunks) document.write(chunk);
        }),
      ).catch((err: unknown) => {
        throw refused ?? err;
      });
      if (document === undefined) throw unserved();
      return this.#output(invoke, document.close());
    }

    await asInput(() => inputs.receive());
    const payloads: Record<string, Buffer[]> = Object.fromEntries(
      invoke.roles.map((role) => [role, []]),
    );
    let inspection: SnapshotInspection | undefined;
    const answered = new Map<number, Buffer>();
    const earlier = new Map<Buffer, string>();
    await asInput(async () => {
      for (const { input, index } of inputs.of("payload")) {
        const bodies = payloads[input.role] ?? [];
        payloads[input.role] = bodies;
        const body = await inputs.body(index);
        bodies.push(body);
        if (input.fetchedAt !== undefined) earlier.set(body, input.fetchedAt);
        if (invoke.receipts !== undefined) answered.set(index, body);
      }
      // zlib holds its output chunks, a second copy of the bodies, until the
      // turn that ends the gunzip is over; the decode would run inside it.
      await nextTurn();
      if (mode === "full") {
        inspection = inspectSnapshotCompleteness(feed, payloads["main"] ?? []);
      }
    });
    const ctx = await this.#context(invoke, inputs);
    ctx.answeredAt = (body) => earlier.get(body);
    if (invoke.receipts !== undefined) {
      ctx.answers = invoke.receipts.map((receipt) => {
        const body = receipt.input === undefined ? undefined : answered.get(receipt.input);
        return body === undefined ? receipt : { ...receipt, body };
      });
    }
    if (mode === "status") {
      const [index] = inputs.of("status-index");
      if (reader.status === undefined) throw unserved();
      if (index === undefined) throw new Error(`${slot}: live states need the index placing them`);
      const placed = (await asInput(() => inputs.compiled(index))) as StatusIndex;
      const { observations, observationRevisions, rejected, unplaced } = reader.status(
        feed,
        payloads,
        ctx,
        placed,
      );
      return {
        records: {
          observations,
          revisions: (observationRevisions ?? []) as unknown as Record<string, unknown>[],
        },
        facts: { rejected, ...(unplaced === undefined ? {} : { unplaced }) },
      };
    }
    let output: ParseOutput;
    if (mode === "cell") {
      const { cell } = ctx;
      if (reader.cell === undefined) throw unserved();
      if (cell === undefined) throw new Error(`${slot}: a cell read names its cell`);
      output = reader.cell(feed, payloads, { ...ctx, cell });
    } else {
      if (reader.full === undefined) throw unserved();
      output = reader.full(feed, payloads, ctx);
    }
    return { ...this.#output(invoke, output), ...(inspection ? { inspection } : {}) };
  }

  #output(invoke: SlotInvoke, output: ParseOutput): Result {
    const { statusIndex, state, ...decoded } = output;
    return {
      ...split(decoded),
      ...(statusIndex ? { artifact: { name: "status-index", data: compile(statusIndex) } } : {}),
      ...(state
        ? {
            state: {
              version: state.version,
              data: Buffer.from(state.data),
              ...(invoke.state ? { base: invoke.state.revision } : {}),
            },
          }
        : {}),
    };
  }

  /** Sends a result as the host makes room for it: the records, the artifacts, then the end. */
  async #send(invocation: string, result: Result, drain: () => unknown): Promise<void> {
    const channel = this.#channel;
    const counts: Partial<Record<ResultClass, number>> = {};
    for (const [cls, records] of Object.entries(result.records) as [RecordClass, never[]][]) {
      await this.#sendRecords(cls, records, counts);
    }
    const { artifact, state } = result;
    if (artifact !== undefined) await this.#sendArtifact(artifact.name, artifact.data);
    if (state !== undefined) await this.#sendArtifact("state", state.data);
    const { referenceOutdated: _, ...facts } = result.facts;
    await channel.message({
      type: "done",
      invocation,
      seq: channel.seq,
      facts: {
        ...facts,
        ...(this.#outdated.size > 0 ? { referenceOutdated: [...this.#outdated] } : {}),
      },
      counts,
      skips: drain(),
      ...(result.inspection ? { inspection: result.inspection } : {}),
      ...(state
        ? { state: { version: state.version, ...(state.base ? { base: state.base } : {}) } }
        : {}),
    });
  }

  /** Sends records in batches and lets go of them, adding them to the counts of the result. */
  async #sendRecords(
    cls: ResultClass,
    records: Record<string, unknown>[],
    counts: Partial<Record<ResultClass, number>>,
  ): Promise<void> {
    if (records.length === 0) return;
    const channel = this.#channel;
    counts[cls] = (counts[cls] ?? 0) + records.length;
    for (const groups of batches(records)) {
      const text = recordsText(channel.invocation, channel.seq, cls, groups);
      await channel.credited(CONTROL_FRAME, Buffer.from(text));
      channel.seq++;
    }
    records.length = 0;
  }

  async #sendArtifact(name: ArtifactName, data: Buffer): Promise<void> {
    const channel = this.#channel;
    for (let at = 0; at < data.length; at += MAX_CHUNK_BYTES) {
      await channel.credited(CHUNK_FRAME, data.subarray(at, at + MAX_CHUNK_BYTES));
    }
    await channel.message({
      type: "artifact",
      invocation: channel.invocation,
      seq: channel.seq,
      name,
      digest: createHash("sha256").update(data).digest("hex"),
      bytes: data.length,
    });
    channel.seq++;
  }
}

/**
 * Serves `importer` on standard input and output: the entry of every built
 * artifact. It names the digest of the file it runs from as it reads it
 * itself, so the host knows the bytes it verified are the ones that answer.
 */
export async function serve(importer: Importer): Promise<void> {
  const artifact = createHash("sha256")
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .digest("hex");
  await serveOver(importer, artifact, process.stdin, process.stdout);
}

/** Serves `importer` as the artifact of that digest until `input` ends; throws on a breach of the protocol. */
export const serveOver = (
  importer: Importer,
  artifact: string,
  input: Readable,
  output: Writable,
): Promise<void> => new Service(importer, new Channel(input, output)).run(artifact);
