import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { autobahnIndexResolver } from "../autobahn.js";
import { roadChildren } from "../child-schema.js";
import vendored from "../snapshots/autobahn-index.json" with { type: "json" };
import { jsonResponder } from "./json-responder.js";
import { readRegistry } from "./read-registry.js";

const INDEX = path.resolve(
  import.meta.dirname,
  "../../__tests__/fixtures/autobahn/road-index.json",
);

/** The catalogue parent, naming the road index the resolver reads. */
const PARENT = {
  endpoints: { main: { url: "https://verkehr.autobahn.de/o/autobahn/", cadenceSec: 300 } },
};

describe("autobahnIndexResolver", () => {
  const index = JSON.parse(readFileSync(INDEX, "utf8"));

  it("emits warning + closure + roadworks children per unique road (A60/'A60 ' collapse)", async () => {
    const children = await autobahnIndexResolver.resolve(
      PARENT,
      jsonResponder(index),
      readRegistry,
    );
    expect(children).toHaveLength(15); // 5 roads x 3 services
    const urls = children.map((c) => c.endpoints["main"]?.url);
    expect(urls).toContain("https://verkehr.autobahn.de/o/autobahn/A1/services/warning");
    expect(urls).toContain("https://verkehr.autobahn.de/o/autobahn/A1/services/closure");
    expect(urls).toContain("https://verkehr.autobahn.de/o/autobahn/A1/services/roadworks");
    expect(urls.some((u) => u?.includes("A60%20") || u?.includes("A60 "))).toBe(false);
    for (const child of children) {
      // No licence of its own: the child inherits the parent's licence and reviewed terms.
      expect(child.license).toBeUndefined();
      expect(child.selectionState).toBe("approved");
    }
    expect(new Set(children.map((c) => c.qualifier)).size).toBe(children.length);
    expect(children.map((c) => c.qualifier)).toContain("a1-warning");
  });

  it("names a child by road and service only, leaving region, operator and product to its parent", async () => {
    const [child] = await autobahnIndexResolver.resolve(PARENT, jsonResponder(index), readRegistry);
    expect(child).not.toHaveProperty("operator");
    expect(child).not.toHaveProperty("product");
    expect(child!.qualifier).toMatch(/^a\d+-(warning|closure|roadworks)$/);
  });

  it("polls roadworks three times slower than the incident services", async () => {
    const children = await autobahnIndexResolver.resolve(
      PARENT,
      jsonResponder(index),
      readRegistry,
    );
    const bySuffix = (suffix: string) =>
      children.filter((c) => c.endpoints["main"]?.url?.endsWith(`/services/${suffix}`));

    expect(bySuffix("roadworks")).not.toHaveLength(0);
    for (const c of bySuffix("roadworks")) expect(c.endpoints["main"]?.cadenceSec).toBe(900);
    for (const c of [...bySuffix("warning"), ...bySuffix("closure")]) {
      expect(c.endpoints["main"]?.cadenceSec).toBe(300);
    }
  });

  it("reads the index its parent names and puts each road's services under it", async () => {
    const requested: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(JSON.stringify(index));
    }) as typeof fetch;
    const mirror = {
      endpoints: { main: { url: "https://mirror.example.test/ab/", cadenceSec: 300 } },
    };
    const children = await autobahnIndexResolver.resolve(mirror, fetchFn, readRegistry);
    expect(requested).toEqual(["https://mirror.example.test/ab/"]);
    expect(children.map((c) => c.endpoints["main"]?.url)).toContain(
      "https://mirror.example.test/ab/A1/services/warning",
    );
    expect(
      children.every((c) =>
        c.endpoints["main"]?.url?.startsWith("https://mirror.example.test/ab/"),
      ),
    ).toBe(true);
  });

  it("puts the services under the index whether or not its URL ends in a slash", async () => {
    const bare = {
      endpoints: { main: { url: "https://mirror.example.test/ab", cadenceSec: 300 } },
    };
    const children = await autobahnIndexResolver.resolve(bare, jsonResponder(index), readRegistry);
    expect(children.map((c) => c.endpoints["main"]?.url)).toContain(
      "https://mirror.example.test/ab/A1/services/warning",
    );
  });

  it("round-trips its children through the snapshot unchanged", async () => {
    const live = await autobahnIndexResolver.resolve(PARENT, jsonResponder(index), readRegistry);
    expect(roadChildren(JSON.parse(JSON.stringify(live)))).toEqual(live);
    expect(autobahnIndexResolver.snapshot).toEqual(vendored);
    expect(autobahnIndexResolver.snapshot.length).toBeGreaterThan(0);
  });

  it("throws when the index responds non-ok", async () => {
    await expect(
      autobahnIndexResolver.resolve(PARENT, jsonResponder("", 503), readRegistry),
    ).rejects.toThrow(/503/);
  });

  it("reports the index error without waiting for body cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    await expect(
      autobahnIndexResolver.resolve(PARENT, async () => response, readRegistry),
    ).rejects.toThrow(new Error("HTTP 503 fetching the registry of autobahn-index"));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("returns no children when the index has no roads array", async () => {
    expect(await autobahnIndexResolver.resolve(PARENT, jsonResponder({}), readRegistry)).toEqual(
      [],
    );
  });

  it("returns no children when roads is present but not an array", async () => {
    expect(
      await autobahnIndexResolver.resolve(PARENT, jsonResponder({ roads: "x" }), readRegistry),
    ).toEqual([]);
  });

  it.each(["A1/../../admin", "//elsewhere.test", "A1?x", "A1#x", "https://elsewhere.test/"])(
    "puts whatever the index calls a road under the index alone: %s",
    async (road) => {
      const children = await autobahnIndexResolver.resolve(
        PARENT,
        jsonResponder({ roads: [road] }),
        readRegistry,
      );
      const base = `https://verkehr.autobahn.de/o/autobahn/${encodeURIComponent(road)}/services/`;
      expect(children).toHaveLength(3);
      for (const child of children) {
        const url = new URL(child.endpoints["main"]!.url!).href;
        expect(url.startsWith(base)).toBe(true);
      }
    },
  );

  it.each(["..", "."])("refuses a road that is a step of a path: %s", async (road) => {
    await expect(
      autobahnIndexResolver.resolve(PARENT, jsonResponder({ roads: ["A1", road] }), readRegistry),
    ).rejects.toThrow(/is no road under/);
  });

  it("takes the roads of an entry, and no member that would say more", async () => {
    const answers = (entry: object) =>
      autobahnIndexResolver.resolve(PARENT, jsonResponder({}), async (operation) => [
        operation.item.parse(entry),
      ]);
    await expect(answers({ road: "A1" })).resolves.toHaveLength(3);
    await expect(answers({ road: "A1", url: "https://elsewhere.test" })).rejects.toThrow();
  });
});
