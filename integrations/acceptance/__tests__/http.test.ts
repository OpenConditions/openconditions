import { afterEach, describe, expect, it, vi } from "vitest";
import { httpInstance } from "../src/http.js";

const API = new URL("https://omx.test/");

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(response: () => Response) {
  const calls: { url: string; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return response();
  });
  return calls;
}

describe("httpInstance", () => {
  it("asks for a vector tile, not JSON, when it reads a tile", async () => {
    const calls = stubFetch(
      () =>
        new Response(new Uint8Array([0x1a, 0x00]), {
          status: 200,
          headers: { "content-type": "application/x-protobuf" },
        }),
    );
    const instance = httpInstance(API, "session=1", "");
    expect(await instance.getTile("/martin/segment_flow/6/36/18")).toEqual({ status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://omx.test/martin/segment_flow/6/36/18");
    expect(calls[0]?.headers.get("accept")).toBe("application/x-protobuf, */*");
  });

  it("reports an empty tile by its status", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    const instance = httpInstance(API, "session=1", "");
    expect(await instance.getTile("/martin/segment_flow/6/36/18")).toEqual({ status: 204 });
  });

  it("keeps asking for JSON on its other reads", async () => {
    const calls = stubFetch(() => Response.json({ integrations: [] }));
    const instance = httpInstance(API, "session=1", "");
    expect(await instance.get("/api/integrations")).toEqual({
      status: 200,
      body: { integrations: [] },
    });
    await instance.adminGet("/api/admin/jobs");
    expect(calls.map((call) => call.headers.get("accept"))).toEqual([
      "application/json",
      "application/json",
    ]);
    expect(calls[1]?.headers.get("cookie")).toBe("session=1");
  });
});
