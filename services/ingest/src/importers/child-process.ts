import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import {
  CHUNK_FRAME,
  CONTROL_FRAME,
  childMessage,
  type Done,
  decodeJson,
  Exchange,
  encodeJson,
  type FailureStage,
  FrameDecoder,
  type FrameKind,
  frameHeader,
  InputBudget,
  InputExceeded,
  type Invoke,
  MAX_CHUNK_BYTES,
  MAX_CONTROL_BYTES,
  type OpaqueArtifact,
  PROTOCOL_VERSION,
  ProtocolError,
  type Ready,
  type ResultClass,
  type ServedSlot,
  WINDOW_BYTES,
  weigh,
} from "@openconditions/importer-contract";
import { scrubFeedMessage } from "../feed-error.js";
import { type InstalledArtifact, withExecutable } from "./artifacts.js";
import { assertFiltered, confine, nodeUnfit } from "./confine.js";

/** How long a child may take from its start to the handshake. */
const START_MS = 30_000;
/** What one invocation may write to standard error before the rest is dropped. */
const DIAGNOSTIC_BYTES = 64 * 1024;

/**
 * A decode that failed. `stage` says whether its bodies could not be read,
 * which the poll treats as a failed fetch, or no records could be made of
 * them; the loss of the child counts as the latter.
 */
export class ImporterError extends Error {
  constructor(
    readonly stage: FailureStage,
    message: string,
    /** Reference roles whose table lacks something the refused payload names. */
    readonly referenceOutdated: readonly string[] = [],
  ) {
    super(message);
    this.name = "ImporterError";
  }
}

/** The bytes of one input: held whole, or opened while they are read. */
export type InputBody = Buffer | AsyncIterable<Buffer>;

/** An input with what its lane goes by: nothing is given a reader before its size is known. */
export type SizedBody =
  | { body: Buffer; bytes?: undefined }
  | { body: AsyncIterable<Buffer> /** The bytes it decodes to. */; bytes: number };

export interface ChildRequest {
  invoke: Invoke;
  /** One body per input of `invoke`, in its order. */
  bodies: readonly InputBody[];
  classes: ReadonlySet<ResultClass>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ChildAnswer {
  done: Done;
  records: Record<ResultClass, Record<string, unknown>[]>;
  artifacts: ReadonlyMap<string, OpaqueArtifact>;
}

type Process = ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * Starts an artifact's process. It may read its own file and nothing else: no
 * network, no other file, no process, worker or addon. Node holds its reader
 * to that, whose environment has the time zone alone, so that it dates nothing
 * by where the host stands, and where there is a `launcher` ({@link confine}) it
 * runs under that too, since Node lets it signal the process that started it. A native
 * reader gives all of it up itself before it reads anything, and the memory it is
 * told is the whole of its address space.
 */
function start(
  artifact: InstalledArtifact,
  path: string,
  fd: number | undefined,
  launcher: string | undefined,
  heapMb: number,
): Process {
  const stdio: ["pipe", "pipe", "pipe", ...number[]] = [
    "pipe",
    "pipe",
    "pipe",
    ...(fd === undefined ? [] : [fd]),
  ];
  // Node's types only infer non-null pipes for a three-element stdio tuple.
  const launch = (file: string, args: string[], env: NodeJS.ProcessEnv) =>
    spawn(file, args, { env, cwd: "/", stdio }) as Process;
  switch (artifact.target) {
    case "node": {
      const unfit = nodeUnfit();
      if (unfit !== undefined) throw new Error(unfit);
      const reader = [
        process.execPath,
        "--permission",
        ...(fd === undefined ? [] : ["--preserve-symlinks-main"]),
        `--allow-fs-read=${path}`,
        `--max-old-space-size=${heapMb}`,
        path,
      ];
      const [file = process.execPath, ...args] = launcher ? [launcher, ...reader] : reader;
      return launch(file, args, { TZ: "UTC" });
    }
    case "native":
      return launch(path, [String(heapMb * 1024 * 1024)], {});
  }
}

/** Asks the kernel about a child that should be contained: a native one has to say so itself as well. */
async function assertContained(
  { target }: InstalledArtifact,
  ready: Ready,
  launcher: string | undefined,
  pid: number | undefined,
): Promise<void> {
  if (target === "native" && ready.containment === undefined) {
    throw new Error("does not say what contains it");
  }
  if (target === "native" || launcher !== undefined) await assertFiltered(pid);
}

/** One running artifact: it serves one invocation at a time and dies on the first it breaks. */
export class ImporterChild {
  readonly artifact: InstalledArtifact;
  /** What the child says it decodes. */
  served: readonly ServedSlot[] = [];
  /** The auxiliary operations it says it has, by key. */
  auxiliary: readonly string[] = [];
  readonly #process: Process;
  readonly #decoder = new FrameDecoder();
  readonly #log: (line: string) => void;
  readonly #closed: Promise<unknown>;
  /** Takes each frame the child sends; between invocations there is none to take. */
  #onFrame: ((kind: FrameKind, payload: Buffer) => void) | undefined;
  /** Told once when the child is lost, with what is known of it. */
  #onLost: ((reason: Error) => void) | undefined;
  #lost: Error | undefined;
  /** V8 said so before it gave up. */
  #outOfMemory = false;
  #diagnosticBytes = 0;
  /** The last line of standard error: why a process that ended early did. */
  #lastWords = "";

  private constructor(
    artifact: InstalledArtifact,
    path: string,
    fd: number | undefined,
    launcher: string | undefined,
    heapMb: number,
    log: (line: string) => void,
  ) {
    this.artifact = artifact;
    this.#log = log;
    this.#process = start(artifact, path, fd, launcher, heapMb);
    this.#closed = once(this.#process, "close").catch(() => undefined);
    this.#process.on("error", (err) => this.#lose(new Error(`could not run: ${err.message}`)));
    this.#process.on("close", (code, signal) => {
      const heap = this.#outOfMemory ? " (heap out of memory)" : "";
      this.#lose(
        new Error(
          signal === null ? `exited with code ${code}${heap}` : `was killed by ${signal}${heap}`,
        ),
      );
    });
    // A child that dies while it is written to is reported by its exit.
    this.#process.stdin.on("error", () => {});
    this.#process.stdout.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.#process.stderr.setEncoding("utf8");
    this.#process.stderr.on("data", (text: string) => this.#diagnose(text));
  }

  /** Starts the artifact and shakes hands; throws, leaving no process, when it is not the one named. */
  static async start(
    artifact: InstalledArtifact,
    opts: { heapMb: number; log: (line: string) => void; beforeSpawn?: () => void },
  ): Promise<ImporterChild> {
    const launcher = artifact.target === "node" ? await confine() : undefined;
    let child: ImporterChild | undefined;
    try {
      return await withExecutable(artifact, async (path, fd) => {
        opts.beforeSpawn?.();
        child = new ImporterChild(artifact, path, fd, launcher, opts.heapMb, opts.log);
        const ready = await child.#handshake();
        if (ready.artifact !== artifact.digest)
          throw new Error("runs other bytes than the ones verified");
        await assertContained(artifact, ready, launcher, child.pid);
        child.served = ready.slots;
        child.auxiliary = ready.auxiliary ?? [];
        return child;
      });
    } catch (err) {
      if (!child) throw err;
      await child.kill();
      const reason = child.#named(err);
      if (child.#lastWords !== "") reason.message += `: ${child.#lastWords}`;
      throw reason;
    }
  }

  /** Whether the child can take another invocation. */
  get alive(): boolean {
    return this.#lost === undefined;
  }

  get pid(): number | undefined {
    return this.#process.pid;
  }

  /** An idle child does not keep the service running. */
  hold(active: boolean): void {
    const { stdin, stdout, stderr } = this.#process;
    for (const part of [this.#process, stdin, stdout, stderr] as unknown as {
      ref(): void;
      unref(): void;
    }[]) {
      if (active) part.ref();
      else part.unref();
    }
  }

  /** Ends the process and waits until it is gone. */
  async kill(reason = new Error("was stopped")): Promise<void> {
    this.#lose(reason);
    this.hold(true);
    this.#process.kill("SIGKILL");
    await this.#closed;
  }

  /**
   * Runs one invocation. Its answer is one once the child was sent every input
   * it is given whole, gave its result and settled the invocation ({@link Exchange}).
   * Any breach of the protocol, a timeout, an abort or an input that cannot be
   * sent whole ends the child and rejects the whole answer. A decode the reader
   * itself refused leaves it running, and ends what it was still being sent.
   */
  async run(request: ChildRequest): Promise<ChildAnswer> {
    const { invoke } = request;
    request.signal?.throwIfAborted();
    const budget = asInput(() => new InputBudget(invoke.inputs, invoke.limits));
    const exchange = new Exchange({
      invocation: invoke.invocation,
      inputs: invoke.inputs,
      classes: request.classes,
      limits: invoke.limits,
      windowBytes: WINDOW_BYTES,
    });
    const records: ChildAnswer["records"] = {
      situations: [],
      features: [],
      observations: [],
      offers: [],
      revisions: [],
      items: [],
    };
    const outlet = new Outlet(WINDOW_BYTES);
    /** The inputs on their way. */
    let sending: Promise<void> = Promise.resolve();
    /** Result bytes taken in and not yet given back as credit. */
    let taken = 0;
    this.#diagnosticBytes = 0;

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const done = await new Promise<Done>((resolve, reject) => {
        this.#onLost = (reason) => reject(new ImporterError("decode", this.#named(reason).message));
        timer = setTimeout(
          () => reject(new ImporterError("decode", this.#named(new Error("timed out")).message)),
          request.timeoutMs,
        );
        onAbort = () => reject(request.signal?.reason);
        request.signal?.addEventListener("abort", onAbort, { once: true });

        /** What the invocation comes to once it is settled. */
        let settle = () => {};
        const ended = (outcome: () => void) => {
          settle = outcome;
          outlet.close();
          // Asked after the read that held the result: what came with it came unasked.
          queueMicrotask(() => {
            exchange.settle();
            void this.#message({ type: "settle", invocation: invoke.invocation });
          });
        };
        const giveBack = (bytes: number) => {
          taken += bytes;
          if (taken < WINDOW_BYTES / 2 || exchange.finished) return;
          exchange.grant(taken);
          void this.#message({ type: "credit", invocation: invoke.invocation, bytes: taken });
          taken = 0;
        };
        this.#onFrame = (kind, payload) => {
          try {
            if (kind === CHUNK_FRAME) {
              exchange.chunk(payload);
              giveBack(payload.length);
              return;
            }
            const event = exchange.accept(payload);
            switch (event.type) {
              case "need":
                sending = this.#sendInputs(event.inputs, request, { exchange, budget, outlet });
                sending.catch(reject);
                return;
              case "credit":
                outlet.add(event.bytes);
                return;
              case "records": {
                const list = records[event.class];
                for (const record of event.records) list.push(record);
                giveBack(payload.length);
                return;
              }
              case "failed": {
                const { stage, message, referenceOutdated } = event.failed;
                const refusal = scrubFeedMessage(message);
                ended(() => reject(new ReaderRefusal(stage, refusal, referenceOutdated)));
                return;
              }
              case "done":
                ended(() => resolve(event.done));
                return;
              case "settled":
                // Nothing may follow, in this read or a later one: see `#receive`.
                this.#onFrame = undefined;
                settle();
            }
          } catch (err) {
            reject(new ImporterError("decode", this.#named(err).message));
          }
        };
        if (this.#lost !== undefined) this.#onLost(this.#lost);
        this.#message(invoke).catch(reject);
      });
      // Whatever came with the last frame voids it.
      if (this.#lost !== undefined) {
        throw new ImporterError("decode", this.#named(this.#lost).message);
      }
      return { done, records, artifacts: exchange.artifacts };
    } catch (err) {
      // The reader's own refusal is an answer; anything else leaves the child in no known state.
      if (!(err instanceof ReaderRefusal)) await this.kill();
      throw err;
    } finally {
      clearTimeout(timer);
      if (onAbort) request.signal?.removeEventListener("abort", onAbort);
      this.#onFrame = undefined;
      this.#onLost = undefined;
      outlet.close();
      await sending.catch(() => undefined);
    }
  }

  /**
   * Sends inputs one after another, each to its `end`, within the budget and
   * the child's credit. It stops between two writes once the outlet is closed,
   * and lets go of a body it has not read to its end.
   */
  async #sendInputs(
    inputs: readonly number[],
    { invoke, bodies }: ChildRequest,
    { exchange, budget, outlet }: { exchange: Exchange; budget: InputBudget; outlet: Outlet },
  ): Promise<void> {
    for (const index of inputs) {
      const body = bodies[index];
      if (body === undefined) throw new Error(`input ${index} has no body`);
      const held = Buffer.isBuffer(body);
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of outlet.through(held ? [body] : body)) {
        // A held body was counted before the child was asked for anything.
        if (!held) asInput(() => budget.sent(chunk.length));
        hash.update(chunk);
        bytes += chunk.length;
        for (let at = 0; at < chunk.length; at += MAX_CHUNK_BYTES) {
          const part = chunk.subarray(at, at + MAX_CHUNK_BYTES);
          if (!(await outlet.spend(part.length))) return;
          await this.#write(CHUNK_FRAME, part);
        }
      }
      if (outlet.closed) return;
      // Told before it is written: the child may answer before the write returns.
      exchange.delivered(index);
      await this.#message({
        type: "end",
        invocation: invoke.invocation,
        input: index,
        digest: hash.digest("hex"),
        bytes,
      });
    }
  }

  #handshake(): Promise<Ready> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("did not answer the handshake")), START_MS);
      const settle = () => {
        clearTimeout(timer);
        this.#onFrame = undefined;
        this.#onLost = undefined;
      };
      this.#onLost = (reason) => {
        settle();
        reject(reason);
      };
      this.#onFrame = (kind, payload) => {
        settle();
        try {
          if (weigh(payload) > MAX_CONTROL_BYTES) {
            throw new ProtocolError("limit_exceeded", "its handshake is too large");
          }
          const message = kind === CONTROL_FRAME ? childMessage(decodeJson(payload)) : undefined;
          if (message?.type !== "ready")
            throw new ProtocolError("unexpected_message", "no handshake");
          resolve(message);
        } catch (err) {
          reject(err);
        }
      };
      if (this.#lost !== undefined) this.#onLost(this.#lost);
      void this.#message({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        artifact: this.artifact.digest,
        limits: {
          controlBytes: MAX_CONTROL_BYTES,
          chunkBytes: MAX_CHUNK_BYTES,
          windowBytes: WINDOW_BYTES,
        },
      });
    });
  }

  /** Between invocations the child owes nothing: a single byte then is a breach. */
  #receive(chunk: Buffer): void {
    if (this.#lost !== undefined) return;
    const unasked = () =>
      new ProtocolError("after_terminal", "sent something no invocation asked for");
    try {
      for (const { kind, payload } of this.#decoder.push(chunk)) {
        if (this.#onFrame === undefined) throw unasked();
        this.#onFrame(kind, payload);
      }
      if (this.#onFrame === undefined && this.#decoder.midFrame) throw unasked();
    } catch (err) {
      void this.kill(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Passes standard error on line by line, scrubbed, up to the invocation's allowance. */
  #diagnose(text: string): void {
    this.#outOfMemory ||= text.includes("heap out of memory");
    // What V8 prints on its way out is a page of its own frames; the exit names the cause.
    if (this.#outOfMemory || this.#diagnosticBytes > DIAGNOSTIC_BYTES) return;
    this.#diagnosticBytes += text.length;
    for (const line of text.slice(0, DIAGNOSTIC_BYTES).split("\n")) {
      if (line.trim() === "") continue;
      this.#lastWords = scrubFeedMessage(line);
      this.#log(this.#lastWords);
    }
    if (this.#diagnosticBytes > DIAGNOSTIC_BYTES) this.#log("further output dropped");
  }

  #lose(reason: Error): void {
    if (this.#lost !== undefined) return;
    this.#lost = reason;
    this.#onLost?.(reason);
  }

  #named(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    return new Error(`the importer ${this.artifact.family} ${message}`);
  }

  #message(value: unknown): Promise<void> {
    return this.#write(CONTROL_FRAME, encodeJson(value));
  }

  /** Resolves once the bytes are handed over, also to a child that is gone. */
  async #write(kind: FrameKind, payload: Buffer): Promise<void> {
    const header = frameHeader(kind, payload.length);
    const { stdin } = this.#process;
    await new Promise<void>((resolve) => {
      stdin.cork();
      stdin.write(header);
      stdin.write(payload, () => resolve());
      stdin.uncork();
    });
  }
}

/** The reader answered that it cannot decode this: the child is fine. */
class ReaderRefusal extends ImporterError {}

/** Runs `take` and has what it finds too large count as an input that cannot be read. */
function asInput<T>(take: () => T): T {
  try {
    return take();
  } catch (err) {
    throw err instanceof InputExceeded ? new ImporterError("input", err.message) : err;
  }
}

/**
 * What the host may still send, spent by frames and refilled as the child takes
 * them in. Closing it ends whoever waits for credit, or for more of a body.
 */
class Outlet {
  #balance: number;
  #wake: (() => void) | undefined;
  closed = false;
  #end = () => {};
  readonly #ended = new Promise<undefined>((resolve) => {
    this.#end = () => resolve(undefined);
  });

  constructor(balance: number) {
    this.#balance = balance;
  }

  add(bytes: number): void {
    this.#balance += bytes;
    this.#wake?.();
  }

  close(): void {
    this.closed = true;
    this.#end();
    this.#wake?.();
  }

  /** Waits for a positive balance and spends `bytes` of it; false once it is closed. */
  async spend(bytes: number): Promise<boolean> {
    while (this.#balance <= 0 && !this.closed) {
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
    }
    this.#balance -= bytes;
    return !this.closed;
  }

  /** The chunks of a body until it is closed, also where the body itself has stalled. */
  async *through(body: AsyncIterable<Buffer> | Iterable<Buffer>): AsyncGenerator<Buffer> {
    const chunks =
      Symbol.asyncIterator in body ? body[Symbol.asyncIterator]() : body[Symbol.iterator]();
    let whole = false;
    try {
      while (!this.closed) {
        const next = await Promise.race([chunks.next(), this.#ended]);
        if (next === undefined) return;
        if (next.done) {
          whole = true;
          return;
        }
        yield next.value;
      }
    } finally {
      // Not waited for: a stalled body lets go only once its source does.
      if (!whole) void Promise.resolve(chunks.return?.()).catch(() => undefined);
    }
  }
}
