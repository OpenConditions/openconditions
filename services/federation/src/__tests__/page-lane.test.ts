import { describe, expect, it } from "vitest";
import { PageLane } from "../pull-routes.js";

/** Pages that end when they are told to, in the order they were begun. */
function pages(lane: PageLane) {
  const begun: string[] = [];
  const ends: (() => void)[] = [];
  return {
    begun,
    ask: (peer: string, name = peer, gone?: AbortSignal) =>
      lane.run(
        peer,
        () =>
          new Promise<string>((resolve) => {
            begun.push(name);
            ends.push(() => resolve(name));
          }),
        gone,
      ),
    async endNext() {
      ends.shift()?.();
      // The next begins once the promises of the one that ended have run.
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

describe("the page lane", () => {
  it("makes one page of a peer at a time, whatever room there is", async () => {
    const { begun, ask, endNext } = pages(new PageLane(3));
    const mine = [ask("a", "a1"), ask("a", "a2")];
    expect(begun).toEqual(["a1"]);
    await endNext();
    expect(begun).toEqual(["a1", "a2"]);
    await endNext();
    expect(await Promise.all(mine)).toEqual(["a1", "a2"]);
  });

  it("gives every peer its turn, however many pages another asks for", async () => {
    const { begun, ask, endNext } = pages(new PageLane(1, 4));
    const many = Array.from({ length: 23 }, (_, i) => ask("greedy", `greedy${i}`));
    const others = ["b", "c", "b"].map((peer, i) => ask(peer, `${peer}${i}`));
    for (let i = 0; i < 8; i += 1) await endNext();
    // The five it may have under way or waiting, and the turns between them; the rest was sent back.
    expect(begun).toEqual([
      "greedy0",
      "greedy1",
      "b0",
      "c1",
      "greedy2",
      "b2",
      "greedy3",
      "greedy4",
    ]);
    expect(await Promise.all(others)).toEqual(["b0", "c1", "b2"]);
    expect((await Promise.all(many)).filter((page) => page === undefined)).toHaveLength(18);
  });

  it("makes no page for a request whose peer hung up while it waited", async () => {
    const { begun, ask, endNext } = pages(new PageLane(1, 2));
    const gone = new AbortController();
    const first = ask("a", "a1");
    const left = [ask("a", "a2", gone.signal), ask("b", "b1", gone.signal)];
    const stays = ask("a", "a3");
    gone.abort();
    expect(await Promise.all(left)).toEqual([undefined, undefined]);
    // Its place is free again at once.
    const later = ask("a", "a4");
    for (let i = 0; i < 3; i += 1) await endNext();
    expect(await Promise.all([first, stays, later])).toEqual(["a1", "a3", "a4"]);
    expect(begun).toEqual(["a1", "a3", "a4"]);
  });

  it("keeps the peer's other requests when one that had its turn hangs up", async () => {
    const { begun, ask, endNext } = pages(new PageLane(1));
    const answered = new AbortController();
    const all = [ask("a", "a1"), ask("a", "a2", answered.signal)];
    await endNext();
    await endNext();
    all.push(ask("a", "a3"), ask("a", "a4"));
    answered.abort();
    await endNext();
    await endNext();
    expect(await Promise.all(all)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(begun).toHaveLength(4);
  });

  it("lets so many peers have a page at once, and goes on after one that failed", async () => {
    const lane = new PageLane(2);
    const { begun, ask, endNext } = pages(lane);
    const all = ["a", "b", "c"].map((peer) => ask(peer));
    expect(begun).toEqual(["a", "b"]);
    await endNext();
    expect(begun).toEqual(["a", "b", "c"]);
    await endNext();
    await endNext();
    expect(await Promise.all(all)).toEqual(["a", "b", "c"]);
    await expect(lane.run("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await lane.run("a", async () => "after")).toBe("after");
  });
});
