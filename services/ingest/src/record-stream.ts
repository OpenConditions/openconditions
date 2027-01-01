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

/** Why a selection cannot be followed, or no longer. */
export interface StreamLimit {
  /**
   * More matches than one stream may hold, the streams together hold as much as they
   * may now, or the first read failed: nothing can be told of the selection yet.
   */
  reason: "too_many" | "no_room" | "unavailable";
  message: string;
}

const TOO_MANY: StreamLimit = {
  reason: "too_many",
  message: "too many situations match; ask for a smaller area, fewer kinds or one source",
};
const NO_ROOM: StreamLimit = {
  reason: "no_room",
  message: "the live streams hold as much as they may",
};
const UNAVAILABLE: StreamLimit = {
  reason: "unavailable",
  message: "the situations cannot be read at the moment",
};

/** A live stream that is asked for. */
export interface StreamRequest {
  /** What is streamed: requests of the same share one snapshot and its polls. */
  filter: string;
  /** Who it counts for; the operator's count for nobody. */
  client: string | undefined;
  output: Writable;
  /**
   * Reads one snapshot in pages, stopping as soon as accept returns false.
   * Returns false when it stopped by itself before the end.
   */
  read: (accept: (page: readonly Rec[]) => boolean) => Promise<boolean>;
  /** Called once, before anything is written. */
  begin?: () => void;
  /** Called instead when nothing was written and nothing will be; the output is the caller's again. */
  refuse?: (limit: StreamLimit) => void;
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
 *
 * A `remove` says that a record is gone, so a selection is followed whole or not
 * at all: one that does not fit is refused, and one that outgrows its place ends
 * with a `limit` frame. Where all snapshots together are too much, the largest
 * goes, and never one already followed for the sake of a new one.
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
      return NO_ROOM.message;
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

  /** Whether `snapshot` may hold `bytes`, once larger ones than that made room for one that is followed. */
  #roomFor(snapshot: Snapshot, bytes: number): boolean {
    while (bytes + this.#bytes(snapshot) > this.#mostBytes) {
      const [filter, largest] = [...this.#snapshots]
        .filter(([, other]) => other !== snapshot)
        .reduce<[string, Snapshot] | []>(
          (most, other) => ((most[1]?.bytes ?? 0) >= other[1].bytes ? most : other),
          [],
        );
      if (snapshot.polls === 0 || largest === undefined || largest.bytes <= bytes) return false;
      this.#end(filter as string, largest, NO_ROOM);
    }
    return true;
  }

  /** Ends every stream of a snapshot and lets go of what it holds. */
  #end(filter: string, snapshot: Snapshot, limit: StreamLimit): void {
    this.#snapshots.delete(filter);
    clearTimeout(snapshot.timer);
    snapshot.entries.clear();
    snapshot.removed.clear();
    snapshot.bytes = 0;
    for (const follower of snapshot.followers) follower.end(limit);
  }

  /** Polls for a snapshot for as long as a stream goes by it. */
  async #follow(filter: string, snapshot: Snapshot): Promise<void> {
    const wanted = () => this.#snapshots.get(filter) === snapshot;
    const turn = this.#polling.then(async () => {
      if (!wanted()) return;
      const started = performance.now();
      try {
        const limit = await snapshot.poll((bytes) => this.#roomFor(snapshot, bytes), wanted);
        if (limit !== undefined && wanted()) {
          this.#end(filter, snapshot, this.#mostBytes < snapshot.asked ? TOO_MANY : limit);
        }
      } catch (error) {
        for (const follower of snapshot.followers) {
          follower.request.onError(error);
          break;
        }
        // Who was sent something waits for the next poll. Who still waits for an answer gets one.
        if (snapshot.polls === 0 && wanted()) this.#end(filter, snapshot, UNAVAILABLE);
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
  /** What the last poll would have taken, as far as it got. */
  asked = 0;
  timer: NodeJS.Timeout | undefined;

  constructor(private readonly read: StreamRequest["read"]) {}

  /**
   * Takes in what matches now and tells the streams. Returns what was in the way
   * where that is not all of it: then nothing is taken in, since what was not
   * read may hold as well as not.
   */
  async poll(
    roomFor: (bytes: number) => boolean,
    wanted: () => boolean,
  ): Promise<StreamLimit | undefined> {
    const at = this.polls + 1;
    const seen = new Set<string>();
    const found: [string, Entry][] = [];
    let bytes = 0;
    let room = true;
    const whole = await this.read((page) => {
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
        room = roomFor(bytes);
        if (!room) return false;
        seen.add(id);
        if (entry !== known) found.push([id, entry]);
      }
      return true;
    });
    if (!wanted()) return;
    this.asked = bytes;
    if (!room) return NO_ROOM;
    if (!whole) return TOO_MANY;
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
  #begun = false;
  #limit: StreamLimit | undefined;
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

  /** Has the stream say what is in its way, once it is done with what it is at, and end. */
  end(limit: StreamLimit): void {
    this.#limit = limit;
    this.#wake();
  }

  stop = (): void => {
    if (this.#leave()) this.request.output.destroy();
  };

  /** Lets go of the connection; false when it did already. */
  #leave(): boolean {
    if (this.#closed) return false;
    this.#cancellation.abort();
    const { output } = this.request;
    output.off("close", this.stop);
    output.off("error", this.#fail);
    this.#wake();
    this.#ended();
    return true;
  }

  #fail = (error: unknown): void => {
    if (this.#closed) return;
    this.request.onError(error);
    this.stop();
  };

  async #run(): Promise<void> {
    while (!this.#closed) {
      if (this.#limit !== undefined) this.#sayLimit(this.#limit);
      else if (this.snapshot.polls > this.heard) await this.#catchUp();
      else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }

  /** What was sent stays as it was sent: nothing is taken back for a limit. */
  #sayLimit(limit: StreamLimit): void {
    const { output, refuse } = this.request;
    if (!this.#leave()) return;
    if (!this.#begun && refuse !== undefined) {
      refuse(limit);
      return;
    }
    if (!this.#begun) this.request.begin?.();
    output.end(sseFrame({ event: "limit", data: limit }));
  }

  /** Sends what changed up to the latest poll, and what changes meanwhile the next time. */
  async #catchUp(): Promise<void> {
    const { entries, removed, polls } = this.snapshot;
    const from = this.heard;
    const started = performance.now();
    let sent = 0;
    const isNew = (at: number) => at > from && at <= polls;
    const write = async (frame: string) => {
      if (!this.#begun) {
        this.#begun = true;
        this.request.begin?.();
      }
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
    if (this.#closed || this.#limit !== undefined) return;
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
