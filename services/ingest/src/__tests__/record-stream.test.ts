import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordStreams, type RecordStreamsOptions, type StreamRequest } from "../record-stream.js";

type Rec = Record<string, unknown>;

function situation(id: string, contentHash = "h1", over: Rec = {}): Rec {
  return { id, class: "situation", kind: "closure", contentHash, ...over };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A connection; a stalled one takes one frame each time it is told to. */
function writer(stalled = false) {
  const frames: string[] = [];
  const pending: Array<() => void> = [];
  const output = new Writable({
    highWaterMark: stalled ? 1 : 16_384,
    write(chunk, _encoding, callback) {
      frames.push(chunk.toString());
      if (stalled) pending.push(callback);
      else callback();
    },
  });
  const ids = () => frames.flatMap((frame) => /^id: (.*)$/m.exec(frame)?.[1] ?? []);
  return { output, frames, ids, drain: () => pending.shift()?.() };
}

/** What each poll finds: the records of each in turn, and the last ones from then on. */
const finding = (...polls: (Rec[] | Error)[]) =>
  vi.fn<StreamRequest["read"]>(async (accept) => {
    const found = polls.length > 1 ? polls.shift() : polls[0];
    if (found instanceof Error) throw found;
    accept(found ?? []);
    return true;
  });

const open: RecordStreams[] = [];
const streamsOf = (options: Partial<RecordStreamsOptions> = {}) => {
  const streams = new RecordStreams({ most: 100, pollMs: 10, ...options });
  open.push(streams);
  return streams;
};
const request = (over: Partial<StreamRequest> & Pick<StreamRequest, "output" | "read">) => ({
  filter: "all",
  client: "192.0.2.1",
  onError: vi.fn(),
  ...over,
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const streams of open.splice(0)) streams.close();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a stream of records", () => {
  it("sends what matches, then what changed and what went, and a ping where nothing did", async () => {
    const { output, frames } = writer();
    const read = finding(
      [situation("a"), situation("b")],
      [situation("a", "h2"), situation("b")],
      [situation("a", "h2")],
      [situation("a", "h2")],
    );
    streamsOf().open(request({ output, read }));
    await settle();
    expect(frames).toEqual([
      'id: a\nevent: situation\ndata: {"id":"a","class":"situation","kind":"closure","contentHash":"h1"}\n\n',
      expect.stringContaining("id: b\n"),
    ]);
    await vi.advanceTimersByTimeAsync(10);
    expect(frames.slice(2)).toEqual([expect.stringContaining('"contentHash":"h2"')]);
    await vi.advanceTimersByTimeAsync(20);
    expect(frames.slice(3)).toEqual(['event: remove\ndata: {"id":"b"}\n\n', ": ping\n\n"]);
  });

  it("does not poll while the last poll is under way", async () => {
    const first = deferred<Rec[]>();
    const { output, frames } = writer();
    const read = vi.fn<StreamRequest["read"]>(async (accept) => {
      accept(await first.promise);
      return true;
    });
    streamsOf().open(request({ output, read }));
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve([situation("a")]);
    // A poll is followed by as long a rest, whatever the interval.
    await vi.advanceTimersByTimeAsync(50);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    expect(read).toHaveBeenCalledTimes(2);
    expect(frames).toEqual([expect.stringContaining("id: a\n"), ": ping\n\n"]);
  });

  it("leaves nothing behind once its connection closes", async () => {
    const pending = deferred<Rec[]>();
    const { output, frames } = writer();
    const read = vi.fn<StreamRequest["read"]>(async (accept) => {
      accept(await pending.promise);
      return true;
    });
    const streams = streamsOf();
    streams.open(request({ output, read }));
    output.destroy();
    await settle();
    expect([streams.size, streams.snapshots]).toEqual([0, 0]);
    pending.resolve([situation("late")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(frames).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps what it sent after a failed poll, and takes back what went meanwhile", async () => {
    const { output, frames } = writer();
    const onError = vi.fn();
    const read = finding([situation("a")], new Error("temporary DB failure"), []);
    streamsOf().open(request({ output, read, onError }));
    await vi.advanceTimersByTimeAsync(20);
    expect(frames).toEqual([
      expect.stringContaining("id: a\n"),
      'event: remove\ndata: {"id":"a"}\n\n',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("says so where its first read fails, and keeps no place for it", async () => {
    const streams = streamsOf({ most: 2 });
    const away = finding(new Error("temporary DB failure"));
    const asked = () =>
      request({ output: writer().output, read: away, begin: vi.fn(), refuse: vi.fn() });
    const waiting = [asked(), asked()];
    for (const each of waiting) streams.open(each);
    expect(streams.size).toBe(2);
    await vi.advanceTimersByTimeAsync(20);
    for (const { begin, refuse } of waiting) {
      expect(begin).not.toHaveBeenCalled();
      expect(refuse).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "unavailable" }),
      );
    }
    expect([streams.size, streams.snapshots]).toEqual([0, 0]);
    expect(away).toHaveBeenCalledTimes(1);
    expect(streams.refusal({ filter: "all", client: "192.0.2.1" })).toBeUndefined();
  });
});

describe("streams of one filter", () => {
  it("share its snapshot and its polls, and a later one starts with what there is", async () => {
    const [one, two, other] = [writer(), writer(), writer()];
    const read = finding([situation("a")], [situation("a"), situation("b")]);
    const elsewhere = finding([situation("c")]);
    const streams = streamsOf();
    streams.open(request({ output: one.output, read }));
    await settle();
    streams.open(request({ output: two.output, read: elsewhere, client: "192.0.2.2" }));
    await settle();
    // Nothing was read for it: another filter alone is another snapshot.
    expect(two.ids()).toEqual(["a"]);
    expect(elsewhere).not.toHaveBeenCalled();
    streams.open(request({ output: other.output, read: elsewhere, filter: "other" }));
    await vi.advanceTimersByTimeAsync(10);
    expect(streams.snapshots).toBe(2);
    expect([one.ids(), two.ids(), other.ids()]).toEqual([["a", "b"], ["a", "b"], ["c"]]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("go on past one that reads slowly, which is sent what is current when it gets there", async () => {
    const [slow, fast] = [writer(true), writer()];
    const read = finding(
      [situation("a"), situation("b"), situation("c")],
      [situation("a"), situation("b", "h2"), situation("d")],
    );
    const streams = streamsOf();
    streams.open(request({ output: slow.output, read }));
    streams.open(request({ output: fast.output, read }));
    await vi.advanceTimersByTimeAsync(10);
    expect(slow.ids()).toEqual(["a"]);
    expect(fast.ids()).toEqual(["a", "b", "c", "b", "d"]);
    for (let i = 0; i < 6; i++) {
      slow.drain();
      await settle();
    }
    // `c` was gone before its turn: that is said, and it is not sent after all.
    expect(slow.ids()).toEqual(["a", "b", "d"]);
    expect(slow.frames.join("")).toContain('"contentHash":"h2"');
    expect(slow.frames.join("")).not.toContain(
      '"id":"b","class":"situation","kind":"closure","contentHash":"h1"',
    );
    expect(slow.frames).toContain('event: remove\ndata: {"id":"c"}\n\n');
  });
});

describe("what one client may hold", () => {
  it("is four streams, whatever they ask for, and the others' are not its", async () => {
    const streams = streamsOf({ most: 6 });
    const add = (client: string | undefined, filter: string) => {
      const refused = streams.refusal({ client, filter });
      if (refused === undefined) {
        streams.open(request({ output: writer().output, read: finding([]), client, filter }));
      }
      return refused;
    };
    for (let i = 0; i < 4; i++) expect(add("192.0.2.1", `f${i}`)).toBeUndefined();
    expect(add("192.0.2.1", "f0")).toMatch(/may open 4/);
    expect(add("192.0.2.2", "f0")).toBeUndefined();
    // The operator's server streams for many people.
    expect(add(undefined, "f0")).toBeUndefined();
    expect(add("192.0.2.3", "f0")).toBe("too many live streams");
  });

  it("is no memory of its own: many slow readers hold one snapshot", async () => {
    const big = Array.from({ length: 200 }, (_, i) =>
      situation(String(i), "h1", { text: "x".repeat(1_000) }),
    );
    const streams = streamsOf();
    const slow = Array.from({ length: 12 }, () => writer(true));
    for (const [i, { output }] of slow.entries()) {
      streams.open(request({ output, read: finding(big), client: `192.0.2.${i}` }));
    }
    await settle();
    expect(streams.snapshots).toBe(1);
    for (const { output, frames } of slow) {
      expect(frames).toHaveLength(1);
      expect(output.writableLength).toBeLessThan(1_500);
    }
  });

  it("ends with a connection that takes in too little, however steadily", async () => {
    const onError = vi.fn();
    const { output, frames, drain } = writer(true);
    const read = finding(Array.from({ length: 50 }, (_, i) => situation(String(i))));
    const streams = streamsOf({ deadlineMs: (bytes) => 100 + bytes });
    streams.open(request({ output, read, onError }));
    await settle();
    // A frame each 99 ms is always before the last one's deadline, and far below the rate.
    for (let i = 0; i < 20 && !output.destroyed; i++) {
      await vi.advanceTimersByTimeAsync(99);
      drain();
      await settle();
    }
    expect(output.destroyed).toBe(false);
    for (let i = 0; i < 20 && !output.destroyed; i++) await vi.advanceTimersByTimeAsync(99);
    expect(output.destroyed).toBe(true);
    expect(frames.length).toBeLessThan(30);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(output.listenerCount("drain")).toBe(0);
    expect(streams.size).toBe(0);
  });
});

describe("what all streams may hold", () => {
  const records = (prefix: string) =>
    Array.from({ length: 10 }, (_, i) =>
      situation(`${prefix}${i}`, "h1", { text: "x".repeat(900) }),
    );

  const limited = (frames: string[]) => frames.filter((f) => f.startsWith("event: limit"));
  const removed = (frames: string[]) => frames.filter((f) => f.startsWith("event: remove"));
  const refusing = () => {
    const connection = { ...writer(), begin: vi.fn(), refuse: vi.fn() };
    return connection;
  };

  it("refuses a selection that is more than one stream may follow, before it says anything", async () => {
    for (const [read, reason] of [
      [finding(records("a")), "too_many"],
      // The reader stopped at its own cap: nobody knows what comes after.
      [vi.fn<StreamRequest["read"]>(async (accept) => !accept([situation("a")])), "too_many"],
    ] as const) {
      const streams = streamsOf({ mostBytes: 5_500 });
      const one = refusing();
      streams.open(request({ ...one, read }));
      await settle();
      expect(one.refuse).toHaveBeenCalledWith(expect.objectContaining({ reason }));
      expect([one.begin.mock.calls, one.frames, one.output.destroyed]).toEqual([[], [], false]);
      expect([streams.size, streams.snapshots, vi.getTimerCount()]).toEqual([0, 0, 0]);
    }
  });

  it("never takes back what may still hold: a stream that outgrows its place says so and ends", async () => {
    const live = records("a").slice(0, 5);
    const read = vi
      .fn<StreamRequest["read"]>()
      .mockImplementationOnce(async (accept) => accept(live))
      // One more, and the cap now leaves out the last one, which still holds.
      .mockImplementation(async (accept) => {
        accept([live[0]!, situation("a00"), ...live.slice(1, 4)]);
        return false;
      });
    const streams = streamsOf();
    const one = { ...writer(), begin: vi.fn(), refuse: vi.fn() };
    streams.open(request({ ...one, read }));
    await vi.advanceTimersByTimeAsync(10);
    expect(one.ids()).toHaveLength(5);
    expect(removed(one.frames)).toEqual([]);
    expect(limited(one.frames)).toEqual([expect.stringContaining('"reason":"too_many"')]);
    expect(one.output.writableEnded).toBe(true);
    expect(one.begin).toHaveBeenCalledTimes(1);
    expect(one.refuse).not.toHaveBeenCalled();
    expect([streams.size, streams.snapshots]).toEqual([0, 0]);
  });

  it("has no room for a new one at the cost of those followed, and asks it to come again", async () => {
    const streams = streamsOf({ mostBytes: 12_000 });
    const [one, two] = [writer(), refusing()];
    streams.open(request({ output: one.output, read: finding(records("a")) }));
    await settle();
    streams.open(request({ ...two, read: finding(records("b")), filter: "other" }));
    await vi.advanceTimersByTimeAsync(20);
    expect(two.refuse).toHaveBeenCalledWith(expect.objectContaining({ reason: "no_room" }));
    expect(two.frames).toEqual([]);
    expect(one.ids()).toHaveLength(10);
    expect([...removed(one.frames), ...limited(one.frames)]).toEqual([]);
  });

  it("ends the largest where those followed grow past it, not the one that grew a little", async () => {
    const streams = streamsOf({ mostBytes: 13_000 });
    const [small, large] = [writer(), writer()];
    const few = records("s").slice(0, 2);
    const longer = [situation("s0", "h2", { text: "x".repeat(2_000) }), few[1]!];
    streams.open(request({ output: small.output, read: finding(few, longer), filter: "small" }));
    await settle();
    streams.open(request({ output: large.output, read: finding(records("l")), filter: "large" }));
    await vi.advanceTimersByTimeAsync(20);
    expect(small.ids()).toEqual(["s0", "s1", "s0"]);
    expect([...removed(small.frames), ...limited(small.frames)]).toEqual([]);
    expect(large.ids()).toHaveLength(10);
    expect(removed(large.frames)).toEqual([]);
    expect(limited(large.frames)).toEqual([expect.stringContaining('"reason":"no_room"')]);
    expect(streams.snapshots).toBe(1);
  });

  it("tells a slow stream as well, which then has nothing of the selection left to wait for", async () => {
    const slow = writer(true);
    const read = vi
      .fn<StreamRequest["read"]>()
      .mockImplementationOnce(async (accept) => accept(records("a")))
      .mockImplementation(async () => false);
    const streams = streamsOf();
    streams.open(request({ output: slow.output, read }));
    await vi.advanceTimersByTimeAsync(10);
    expect(slow.ids()).toEqual(["a0"]);
    expect(streams.snapshots).toBe(0);
    for (let i = 0; i < 3; i++) {
      slow.drain();
      await settle();
    }
    expect(slow.ids()).toEqual(["a0"]);
    expect(limited(slow.frames)).toHaveLength(1);
    expect(streams.size).toBe(0);
  });

  it("reads for one filter at a time", async () => {
    let reading = 0;
    let most = 0;
    const streams = streamsOf();
    for (let i = 0; i < 4; i++) {
      const read: StreamRequest["read"] = async (accept) => {
        most = Math.max(most, ++reading);
        await new Promise((resolve) => setTimeout(resolve, 5));
        reading--;
        accept([]);
        return true;
      };
      streams.open(request({ output: writer().output, read, filter: `f${i}` }));
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(most).toBe(1);
  });
});
