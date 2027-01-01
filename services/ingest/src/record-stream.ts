import { once } from "node:events";
import type { Writable } from "node:stream";
import { recordSignature, sseFrame } from "@openconditions/publishers";
import { answerDeadlineMs, STREAMS_PER_CLIENT, streamBytes } from "./api/bounds.js";

type Rec = Record<string, unknown>;

/** A record as every stream of its filter sends it, and the poll it last changed in. */
interface Entry {
  signature: string;
  frame: string;
  changedAt: number;
}

/** A live stream that is asked for. */
export interface StreamRequest {
  /** What is streamed: requests of the same share one snapshot and its polls. */
  filter: string;
  /** Who it counts for; the operator's count for nobody. */
  client: string | undefined;
  output: Writable;
  /** Read one snapshot in pages, stopping as soon as accept returns false. */
  read: (accept: (page: readonly Rec[]) => boolean) => Promise<void>;
  onError: (error: unknown) => void;
}

export interface RecordStreamsOptions {
  /** Streams open at once, everyone's. */
  most: number;
  pollMs?: number;
  /** What all snapshots may hold together; default {@link streamBytes}. */
  mostBytes?: number;
  /** How long a stream may take to take in so many bytes; default {@link answerDeadlineMs}. */
  deadlineMs?: (bytes: number) => number;
}

/**
 * The public streams of records. Each new or changed record is a frame named by
 * its class, each record gone a `remove` frame, and a poll that changed nothing a
 * ping. All streams of one filter go by one {@link Snapshot}, of which each only
 * keeps how far it is: a client that reads slowly holds no copy of anything, and
 * is sent what is current by the time it gets there.
 */
export class RecordStreams {
  readonly #snapshots = new Map<string, Snapshot>();
  readonly #followers = new Set<Follower>();
  readonly #pollMs: number;
  readonly #mostBytes: number;
  /** One poll at a time for all filters, each followed by as long a rest: streams take half a thread at most. */
  #polling: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RecordStreamsOptions) {
    this.#pollMs = options.pollMs ?? 15_000;
    this.#mostBytes = options.mostBytes ?? streamBytes();
  }

  get size(): number {
    return this.#followers.size;
  }

  /** Snapshots held, which is one for each filter. */
  get snapshots(): number {
    return this.#snapshots.size;
  }

  /** What is in the way of another stream of a client, if anything is. */
  refusal({ filter, client }: Pick<StreamRequest, "filter" | "client">): string | undefined {
    if (this.#followers.size >= this.options.most) return "too many live streams";
    const own = [...this.#followers].filter((follower) => follower.client === client).length;
    if (client !== undefined && own >= STREAMS_PER_CLIENT) {
      return `a client may open ${STREAMS_PER_CLIENT} live streams at once`;
    }
    if (!this.#snapshots.has(filter) && this.#bytes() >= this.#mostBytes) {
      return "the live streams hold as much as they may";
    }
    return undefined;
  }

  /** Starts a stream that {@link refusal} has nothing against; returns what ends it. */
  open(request: StreamRequest): () => void {
    const { filter } = request;
    let snapshot = this.#snapshots.get(filter);
    if (snapshot === undefined) {
      snapshot = new Snapshot(request.read);
      this.#snapshots.set(filter, snapshot);
      void this.#follow(filter, snapshot);
    }
    const follower = new Follower(request, snapshot, this.options.deadlineMs ?? answerDeadlineMs);
    const { followers } = snapshot;
    this.#followers.add(follower);
    followers.add(follower);
    follower.start(() => {
      this.#followers.delete(follower);
      followers.delete(follower);
      if (followers.size > 0) return;
      // Nobody looks at it any more: its memory and its polls go with the last stream.
      clearTimeout(snapshot.timer);
      if (this.#snapshots.get(filter) === snapshot) this.#snapshots.delete(filter);
    });
    return () => follower.stop();
  }

  close(): void {
    for (const follower of this.#followers) follower.stop();
  }

  #bytes(besides?: Snapshot): number {
    let bytes = 0;
    for (const snapshot of this.#snapshots.values()) {
      if (snapshot !== besides) bytes += snapshot.bytes;
    }
    return bytes;
  }

  /** Polls for a snapshot for as long as a stream goes by it. */
  async #follow(filter: string, snapshot: Snapshot): Promise<void> {
    const wanted = () => this.#snapshots.get(filter) === snapshot;
    const turn = this.#polling.then(async () => {
      if (!wanted()) return;
      const started = performance.now();
      try {
        await snapshot.poll(this.#mostBytes - this.#bytes(snapshot), wanted);
      } catch (error) {
        for (const follower of snapshot.followers) {
          follower.request.onError(error);
          break;
        }
      }
      const rest = performance.now() - started;
      if (rest >= 1) await new Promise((resolve) => setTimeout(resolve, rest).unref());
    });
    this.#polling = turn;
    await turn;
    if (!wanted()) return;
    snapshot.timer = setTimeout(() => void this.#follow(filter, snapshot), this.#pollMs);
    snapshot.timer.unref();
  }
}

/** What one filter matches, held once for all its streams. */
class Snapshot {
  readonly followers = new Set<Follower>();
  /** In the order they came in; changed in place, so a stream in the middle of them goes on. */
  readonly entries = new Map<string, Entry>();
  /** The records gone, by the poll that missed them, for as long as a stream has yet to hear of it. */
  readonly removed = new Map<string, number>();
  /** The polls that succeeded. */
  polls = 0;
  bytes = 0;
  timer: NodeJS.Timeout | undefined;

  constructor(private readonly read: StreamRequest["read"]) {}

  /** Takes in what matches now, up to `mostBytes` of it, and tells the streams. */
  async poll(mostBytes: number, wanted: () => boolean): Promise<void> {
    const at = this.polls + 1;
    const seen = new Set<string>();
    const found: [string, Entry][] = [];
    let bytes = 0;
    await this.read((page) => {
      if (!wanted()) return false;
      for (const record of page) {
        const id = String(record["id"]);
        const signature = recordSignature(record);
        const known = this.entries.get(id);
        const entry =
          known?.signature === signature
            ? known
            : {
                signature,
                frame: sseFrame({ event: String(record["class"]), id, data: record }),
                changedAt: at,
              };
        bytes += entry.frame.length;
        if (bytes > mostBytes) return false;
        seen.add(id);
        if (entry !== known) found.push([id, entry]);
      }
      return true;
    });
    if (!wanted()) return;
    for (const id of this.entries.keys()) {
      if (seen.has(id)) continue;
      this.entries.delete(id);
      this.removed.set(id, at);
    }
    for (const [id, entry] of found) {
      this.entries.set(id, entry);
      this.removed.delete(id);
    }
    this.bytes = bytes;
    this.polls = at;
    const heard = Math.min(...[...this.followers].map((follower) => follower.heard));
    for (const [id, gone] of this.removed) if (gone <= heard) this.removed.delete(id);
    for (const follower of this.followers) follower.wake();
  }
}

/** One connection: how far into its snapshot's changes it is. */
class Follower {
  /** The poll up to which everything was sent. */
  heard = 0;
  readonly client: string | undefined;
  readonly #cancellation = new AbortController();
  #wake: () => void = () => {};
  #ended: () => void = () => {};

  constructor(
    readonly request: StreamRequest,
    private readonly snapshot: Snapshot,
    private readonly deadlineMs: (bytes: number) => number,
  ) {
    this.client = request.client;
  }

  get #closed(): boolean {
    return this.#cancellation.signal.aborted;
  }

  start(ended: () => void): void {
    this.#ended = ended;
    const { output } = this.request;
    output.once("close", this.stop);
    output.once("error", this.#fail);
    void this.#run().catch(this.#fail);
  }

  wake(): void {
    this.#wake();
  }

  stop = (): void => {
    if (this.#closed) return;
    this.#cancellation.abort();
    const { output } = this.request;
    output.off("close", this.stop);
    output.off("error", this.#fail);
    output.destroy();
    this.#wake();
    this.#ended();
  };

  #fail = (error: unknown): void => {
    if (this.#closed) return;
    this.request.onError(error);
    this.stop();
  };

  async #run(): Promise<void> {
    while (!this.#closed) {
      if (this.snapshot.polls > this.heard) await this.#catchUp();
      else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }

  /** Sends what changed up to the latest poll, and what changes meanwhile the next time. */
  async #catchUp(): Promise<void> {
    const { entries, removed, polls } = this.snapshot;
    const from = this.heard;
    const started = performance.now();
    let sent = 0;
    const isNew = (at: number) => at > from && at <= polls;
    const write = async (frame: string) => {
      sent += frame.length;
      if (this.request.output.write(frame)) return;
      await this.#drained(this.deadlineMs(sent) - (performance.now() - started));
    };
    for (const { frame, changedAt } of entries.values()) {
      if (this.#closed) return;
      if (isNew(changedAt)) await write(frame);
    }
    // A stream that has sent nothing yet has nothing to take back.
    for (const [id, at] of from > 0 ? removed : []) {
      if (this.#closed) return;
      if (isNew(at)) await write(sseFrame({ event: "remove", data: { id } }));
    }
    if (this.#closed) return;
    if (sent === 0) await write(": ping\n\n");
    this.heard = polls;
  }

  /** Waits until the client took in what was written; one that is too slow is disconnected. */
  async #drained(withinMs: number): Promise<void> {
    const deadline = setTimeout(
      () => this.#fail(new Error("public SSE client did not keep up with its stream")),
      Math.max(0, withinMs),
    );
    deadline.unref();
    try {
      await once(this.request.output, "drain", { signal: this.#cancellation.signal });
    } catch (error) {
      if (!this.#closed) throw error;
    } finally {
      clearTimeout(deadline);
    }
  }
}
