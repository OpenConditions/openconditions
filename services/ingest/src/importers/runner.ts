import { randomBytes } from "node:crypto";
import { coreLog } from "@openconditions/core/server";
import type { Invoke, Lane } from "@openconditions/importer-contract";
import { type ArtifactSource, type InstalledArtifact, verifyArtifact } from "./artifacts.js";
import {
  type ChildAnswer,
  type ChildRequest,
  ImporterChild,
  ImporterError,
} from "./child-process.js";
import { type LaneLayout, type LaneSize, laneLayout, laneOf } from "./lanes.js";

/** How long an idle child stays for its family's next invocation. */
const IDLE_MS = 60_000;

/** How long an invocation may take, its stream's download included. */
const TIMEOUT_MS: Readonly<Record<Lane, number>> = {
  small: 60_000,
  large: 10 * 60_000,
  stream: 15 * 60_000,
};

/** An invocation as its caller writes it: the runner names it and sets its deadline. */
type Unsent<T> = T extends unknown ? Omit<T, "invocation" | "deadline"> : never;

/** One invocation for a family's reader, before a child is found for it. */
interface RunRequest
  extends Pick<ChildRequest, "bodies" | "classes">,
    Partial<Pick<ChildRequest, "signal">> {
  /** The lane its slot declares. */
  lane: Lane;
  /** About how much it reads once its inputs are decoded: a small lane's job too large for it moves. */
  bytes: number;
  invoke: Unsent<Invoke>;
  /** Someone is waiting for the answer: it goes before the polls of its lane. */
  interactive?: boolean;
}

/**
 * Runs readers in supervised children. Nothing else in the service decodes a
 * provider's payload.
 */
export interface ImporterRunner {
  /**
   * The artifact a family's next invocation runs; throws when none is
   * installed, or when it is native and this host turns out unable to contain
   * it. Asked before a publisher is.
   */
  artifact(family: string): Promise<InstalledArtifact>;
  /** Runs one invocation with `artifact`; rejects with nothing of it kept. */
  run(artifact: InstalledArtifact, request: RunRequest): Promise<ChildAnswer>;
  /** The processes running now, for each lane. */
  children(): Readonly<Record<Lane, readonly { family: string; pid: number | undefined }[]>>;
  /**
   * This runner with the artifacts of another source: the same lanes and
   * children, so releases that overlap share one memory budget, and what runs
   * for the one goes on beside the other.
   */
  with(artifacts: ArtifactSource): ImporterRunner;
  /** Starts an artifact once and returns what it serves; throws where it cannot run here. */
  probe(artifact: InstalledArtifact): Promise<Pick<ImporterChild, "served" | "auxiliary">>;
  /** Ends every child; what is under way or still to come fails. */
  close(): Promise<void>;
}

interface Waiting {
  interactive: boolean;
  start: () => void;
  fail: (reason: Error) => void;
}

const closedError = () => new ImporterError("decode", "the importers are closed");

/** One lane: a bounded set of children, each kept warm for its family's next invocation. */
class LanePool {
  readonly #size: LaneSize;
  readonly #idleMs: number;
  /** Children at rest, the longest at rest first, each with the timer that retires it. */
  #idle: { child: ImporterChild; timer: NodeJS.Timeout }[] = [];
  readonly #children = new Set<ImporterChild>();
  /** Children running or being started. */
  #live = 0;
  #active = 0;
  #waiting: Waiting[] = [];
  #closed = false;

  constructor(size: LaneSize, idleMs: number) {
    this.#size = size;
    this.#idleMs = idleMs;
  }

  get children(): ReadonlySet<ImporterChild> {
    return this.#children;
  }

  async run<T>(
    artifact: InstalledArtifact,
    interactive: boolean,
    signal: AbortSignal | undefined,
    job: (child: ImporterChild) => Promise<T>,
  ): Promise<T> {
    await this.#turn(interactive, signal);
    try {
      const child = await this.#take(artifact);
      child.hold(true);
      try {
        return await job(child);
      } finally {
        this.#rest(child);
      }
    } finally {
      this.#active--;
      this.#waiting.shift()?.start();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const { fail } of this.#waiting.splice(0)) fail(closedError());
    for (const { timer } of this.#idle.splice(0)) clearTimeout(timer);
    await Promise.all([...this.#children].map((child) => this.#end(child)));
  }

  /** Waits for a free place, first come first served among those equally urgent. */
  async #turn(interactive: boolean, signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted();
    if (this.#closed) throw closedError();
    if (this.#active < this.#size.active && this.#waiting.length === 0) {
      this.#active++;
      return;
    }
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry: Waiting = {
          interactive,
          start: () => {
            this.#active++;
            resolve();
          },
          fail: reject,
        };
        onAbort = () => {
          this.#waiting = this.#waiting.filter((other) => other !== entry);
          reject(signal?.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const after = interactive ? this.#waiting.findIndex((w) => !w.interactive) : -1;
        this.#waiting.splice(after < 0 ? this.#waiting.length : after, 0, entry);
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  /** The family's warm child, or a new one in place of the longest idle. */
  async #take(artifact: InstalledArtifact): Promise<ImporterChild> {
    // A replaced artifact's child has nothing left to do.
    const stale = this.#idle.filter(
      ({ child }) =>
        !child.alive ||
        (child.artifact.family === artifact.family && child.artifact.digest !== artifact.digest),
    );
    for (const entry of stale) void this.#drop(entry);
    const warm = this.#idle.findLast(({ child }) => child.artifact.digest === artifact.digest);
    if (warm !== undefined) {
      clearTimeout(warm.timer);
      this.#idle = this.#idle.filter((entry) => entry !== warm);
      return warm.child;
    }
    const gone: Promise<void>[] = [];
    while (this.#live >= this.#size.children) {
      const oldest = this.#idle[0];
      if (oldest === undefined) break;
      gone.push(this.#drop(oldest));
    }
    this.#live++;
    try {
      // The memory of the ones it replaces is free before a new one takes its own.
      await Promise.all([...gone, ...stale.map(({ child }) => child.kill())]);
      await verifyArtifact(artifact);
      const child = await ImporterChild.start(artifact, {
        heapMb: this.#size.heapMb,
        log: (line) => coreLog.warn(`[importer] ${artifact.family}: ${line}`),
      });
      if (this.#closed) {
        await child.kill();
        throw closedError();
      }
      this.#children.add(child);
      return child;
    } catch (err) {
      this.#live--;
      throw err instanceof ImporterError
        ? err
        : new ImporterError("decode", err instanceof Error ? err.message : String(err));
    }
  }

  #rest(child: ImporterChild): void {
    if (!child.alive || this.#closed) {
      this.#children.delete(child);
      this.#live--;
      return;
    }
    child.hold(false);
    const entry = { child, timer: setTimeout(() => void this.#drop(entry), this.#idleMs) };
    entry.timer.unref();
    this.#idle.push(entry);
  }

  /** Retires an idle child. */
  #drop(entry: { child: ImporterChild; timer: NodeJS.Timeout }): Promise<void> {
    clearTimeout(entry.timer);
    this.#idle = this.#idle.filter((other) => other !== entry);
    this.#live--;
    return this.#end(entry.child);
  }

  async #end(child: ImporterChild): Promise<void> {
    this.#children.delete(child);
    await child.kill();
  }
}

/**
 * Runs readers from `artifacts` in three lanes: small jobs a few at a time,
 * a large one alone, and a stream's child, which keeps the tables it joins
 * against. Every child has a heap of its own, so one that outgrows it ends
 * alone. The bytes of an artifact are checked each time a process starts from
 * them.
 */
export function createImporterRunner(opts: {
  artifacts: ArtifactSource;
  layout?: LaneLayout;
  idleMs?: number;
  /** Overrides how long an invocation may take; tests only. */
  timeoutMs?: number;
}): ImporterRunner {
  const layout = opts.layout ?? laneLayout();
  const idleMs = opts.idleMs ?? IDLE_MS;
  const lanes: Readonly<Record<Lane, LanePool>> = {
    small: new LanePool(layout.small, idleMs),
    large: new LanePool(layout.large, idleMs),
    stream: new LanePool(layout.stream, idleMs),
  };
  const log = (family: string) => (line: string) => coreLog.warn(`[importer] ${family}: ${line}`);
  /** The native artifacts that ran contained here, by digest. */
  const contained = new Set<string>();
  const probe = async (artifact: InstalledArtifact) => {
    await verifyArtifact(artifact);
    const heapMb = layout.small.heapMb;
    const child = await ImporterChild.start(artifact, { heapMb, log: log(artifact.family) });
    await child.kill();
    return { served: child.served, auxiliary: child.auxiliary };
  };
  /** Starts a native artifact once, to learn whether this kernel contains it. */
  const activate = async (artifact: InstalledArtifact) => {
    if (artifact.target !== "native" || contained.has(artifact.digest)) return;
    await probe(artifact);
    contained.add(artifact.digest);
  };
  const artifactOf = (artifacts: ArtifactSource) => async (family: string) => {
    const artifact = await artifacts.current(family);
    await activate(artifact);
    return artifact;
  };
  const runner: ImporterRunner = {
    artifact: artifactOf(opts.artifacts),
    with: (artifacts) => ({ ...runner, artifact: artifactOf(artifacts) }),
    probe,
    run: (artifact, { invoke, bodies, classes, signal, interactive, ...job }) => {
      const lane = laneOf(job.lane, job.bytes, layout);
      return lanes[lane].run(artifact, interactive === true, signal, (child) => {
        const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS[lane];
        return child.run({
          invoke: {
            ...invoke,
            invocation: randomBytes(8).toString("hex"),
            deadline: new Date(Date.now() + timeoutMs).toISOString(),
          },
          bodies,
          classes,
          timeoutMs,
          ...(signal ? { signal } : {}),
        });
      });
    },
    children: () => {
      const of = (lane: Lane) =>
        [...lanes[lane].children]
          .filter((child) => child.alive)
          .map((child) => ({
            family: child.artifact.family,
            pid: child.pid,
          }));
      return { small: of("small"), large: of("large"), stream: of("stream") };
    },
    async close() {
      await Promise.all([lanes.small.close(), lanes.large.close(), lanes.stream.close()]);
    },
  };
  return runner;
}
