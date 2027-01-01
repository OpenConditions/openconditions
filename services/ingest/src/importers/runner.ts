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
import { nodeUnfit } from "./confine.js";
import {
  isLarge,
  type LaneLayout,
  type LaneSize,
  laneLayout,
  laneOf,
  withinHeap,
} from "./lanes.js";
import { Places, type Wanted } from "./places.js";
import { Turns, WorkTurn } from "./work-turn.js";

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
  /** About how much it reads once its inputs are decoded: whether it is large. */
  bytes: number;
  /** The work it belongs to, which keeps its place past it; without one it is work of its own. */
  turn?: WorkTurn | undefined;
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
   * installed, or when this host turns out unable to contain it. Asked before a
   * publisher is.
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
  /**
   * From now on runs nothing of these digests, each an artifact's or a whole
   * release's, whoever asks and from whatever source: the children that run
   * any of it end, and what they were doing fails. Nothing undoes it.
   */
  refuse(digests: Iterable<string>): void;
  /** Ends every child; what is under way or still to come fails. */
  close(): Promise<void>;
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
  /** Children that were told to end and may still hold their memory. */
  readonly #ending = new Set<Promise<void>>();
  readonly #places: Places;
  #closed = false;
  /** Throws for an artifact that may not run any more. */
  readonly #admit: (artifact: InstalledArtifact) => void;

  constructor(size: LaneSize, idleMs: number, admit: (artifact: InstalledArtifact) => void) {
    this.#size = size;
    this.#idleMs = idleMs;
    this.#admit = admit;
    this.#places = new Places(size.active, size.reserved);
  }

  get children(): ReadonlySet<ImporterChild> {
    return this.#children;
  }

  async run<T>(
    artifact: InstalledArtifact,
    wanted: Wanted,
    job: (child: ImporterChild) => Promise<T>,
  ): Promise<T> {
    const release = await this.#places.take(wanted);
    try {
      const child = await this.#take(artifact);
      child.hold(true);
      try {
        return await job(child);
      } finally {
        this.#rest(child);
      }
    } finally {
      release();
    }
  }

  /** Ends the children `gone` names, at work or idle. */
  end(gone: (artifact: InstalledArtifact) => boolean): void {
    for (const entry of this.#idle.filter(({ child }) => gone(child.artifact))) {
      void this.#drop(entry);
    }
    // The job of one at work fails with it, and gives its place back.
    for (const child of this.#children) if (gone(child.artifact)) void child.kill();
  }

  /** Starts an artifact of its own for a look at it, and ends it again. */
  async try<T>(artifact: InstalledArtifact, look: (child: ImporterChild) => T): Promise<T> {
    this.#admit(artifact);
    const release = await this.#places.take({ interactive: true });
    try {
      const child = await this.#start(artifact);
      this.#live--;
      try {
        return look(child);
      } finally {
        await this.#end(child);
      }
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#places.close(closedError());
    for (const { timer } of this.#idle.splice(0)) clearTimeout(timer);
    await Promise.all([...this.#children].map((child) => this.#end(child)));
  }

  /** The family's warm child, or a new one in place of the longest idle. */
  async #take(artifact: InstalledArtifact): Promise<ImporterChild> {
    this.#admit(artifact);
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
    return this.#start(artifact);
  }

  /** A new child, in place of the longest idle one where there are as many as may be. */
  async #start(artifact: InstalledArtifact): Promise<ImporterChild> {
    while (this.#live >= this.#size.children) {
      const oldest = this.#idle[0];
      if (oldest === undefined) break;
      void this.#drop(oldest);
    }
    this.#live++;
    try {
      // The memory of those that leave is free before a new one takes its own.
      await Promise.all(this.#ending);
      this.#admit(artifact);
      await verifyArtifact(artifact);
      this.#admit(artifact);
      const child = await ImporterChild.start(artifact, {
        heapMb: this.#size.heapMb,
        log: (line) => coreLog.warn(`[importer] ${artifact.family}: ${line}`),
      });
      try {
        // Either may have come about while it started.
        if (this.#closed) throw closedError();
        this.#admit(artifact);
      } catch (err) {
        await child.kill();
        throw err;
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
    const ended = child.kill();
    this.#ending.add(ended);
    try {
      await ended;
    } finally {
      this.#ending.delete(ended);
    }
  }
}

/**
 * Runs readers from `artifacts` in three lanes: small jobs a few at a time, one
 * place among them kept for reads, a large one alone, and a stream's child, which
 * keeps the tables it joins against, or takes turns with large ones where there is
 * memory for one of them only ({@link laneLayout}). Of the work itself, whatever lane it
 * decodes in, one large piece and a few smaller ones are under way at a time,
 * each for as long as its {@link WorkTurn} lasts. Every child has a heap of its
 * own, so one that outgrows it ends alone. The bytes of an artifact are checked
 * each time a process starts from them.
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
  /** What no child is started from any more: artifacts and whole releases, by digest. */
  const refused = new Set<string>();
  const isRefused = ({ digest, release }: InstalledArtifact) =>
    refused.has(digest) || (release !== undefined && refused.has(release));
  const admit = (artifact: InstalledArtifact) => {
    if (!isRefused(artifact)) return;
    throw new ImporterError(
      "decode",
      `the importer ${artifact.family} ${artifact.digest.slice(0, 12)} was withdrawn by its publisher`,
    );
  };
  // Lanes of the same size object are one: their work takes turns with the same children.
  const pools = new Map<LaneSize, LanePool>();
  const poolOf = (lane: Lane): LanePool => {
    const size = layout[lane];
    const pool = pools.get(size) ?? new LanePool(size, idleMs, admit);
    pools.set(size, pool);
    return pool;
  };
  const lanes: Readonly<Record<Lane, LanePool>> = {
    small: poolOf("small"),
    large: poolOf("large"),
    stream: poolOf("stream"),
  };
  const turns = new Turns();
  /** The native artifacts that ran contained here, by digest. */
  const contained = new Set<string>();
  // One of the small children like any other, so a trial takes no memory beside theirs.
  const probe = (artifact: InstalledArtifact) =>
    lanes.small.try(artifact, ({ served, auxiliary }) => ({ served, auxiliary }));
  /** Learns whether an artifact can be held here: a native one is started once, to ask this kernel. */
  const activate = async (artifact: InstalledArtifact) => {
    const unfit = artifact.target === "node" ? nodeUnfit() : undefined;
    if (unfit !== undefined) throw new Error(unfit);
    if (artifact.target !== "native" || contained.has(artifact.digest)) return;
    await probe(artifact);
    contained.add(artifact.digest);
  };
  const artifactOf = (artifacts: ArtifactSource) => async (family: string) => {
    const artifact = await artifacts.current(family);
    admit(artifact);
    await activate(artifact);
    return artifact;
  };
  const runner: ImporterRunner = {
    artifact: artifactOf(opts.artifacts),
    with: (artifacts) => ({ ...runner, artifact: artifactOf(artifacts) }),
    probe,
    refuse: (digests) => {
      const before = refused.size;
      for (const digest of digests) refused.add(digest);
      if (refused.size > before) for (const pool of pools.values()) pool.end(isRefused);
    },
    run: async (artifact, { invoke, bodies, classes, signal, interactive, ...job }) => {
      const lane = laneOf(job.lane, job.bytes, layout);
      const weight = { bytes: job.bytes, large: lane === "large" || isLarge(job.bytes, layout) };
      const turn = job.turn ?? new WorkTurn(artifact.family);
      const wanted = { interactive: interactive === true, group: turn.group, signal };
      try {
        // What belongs to no work of its own keeps nothing past its answer, and work that holds
        // a small place may be waiting for it: only its lane bounds it, unless it is large.
        const counted = job.turn !== undefined || weight.large;
        await turn.begin(counted ? turns : undefined, weight, wanted);
        return await lanes[lane].run(artifact, wanted, (child) => {
          const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS[lane];
          return child.run({
            invoke: {
              ...invoke,
              limits: withinHeap(invoke.limits, weight.large),
              invocation: randomBytes(8).toString("hex"),
              deadline: new Date(Date.now() + timeoutMs).toISOString(),
            },
            bodies,
            classes,
            timeoutMs,
            ...(signal ? { signal } : {}),
          });
        });
      } finally {
        if (job.turn === undefined) turn.end();
      }
    },
    children: () => {
      const of = (lane: Lane) =>
        // Of lanes that share their children, the first says which there are.
        [...(lane === "stream" && lanes.stream === lanes.large ? [] : lanes[lane].children)]
          .filter((child) => child.alive)
          .map((child) => ({
            family: child.artifact.family,
            pid: child.pid,
          }));
      return { small: of("small"), large: of("large"), stream: of("stream") };
    },
    async close() {
      turns.close(closedError());
      await Promise.all([...pools.values()].map((pool) => pool.close()));
    },
  };
  return runner;
}
