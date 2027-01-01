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

  it("bounds each snapshot, and refuses another filter once it is reached", async () => {
    const streams = streamsOf({ mostBytes: 5_500 });
    const [one, two] = [writer(), writer()];
    streams.open(request({ output: one.output, read: finding(records("a")) }));
    await settle();
    expect(one.ids()).toHaveLength(5);
    streams.open(request({ output: two.output, read: finding(records("b")), filter: "other" }));
    await settle();
    expect(two.ids()).toHaveLength(0);
    expect(one.ids()).toHaveLength(5);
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
      };
      streams.open(request({ output: writer().output, read, filter: `f${i}` }));
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(most).toBe(1);
  });
});
