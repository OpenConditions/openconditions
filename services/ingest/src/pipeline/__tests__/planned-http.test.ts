import { expect, it, vi } from "vitest";
import { slotOf } from "../../domains.js";
import type { PlannedRequest } from "../../importers/operations.js";
import { PlannedHttp } from "../planned-http.js";

const slot = slotOf({ id: "nz-geonet-quakes", domain: "hazards", format: "geonet" });
const limits = slot.acquisition!;
const request = (operation = "window"): PlannedRequest => ({
  operation,
  arguments: {},
  descriptor: slot.operations![operation]!,
  url: "https://service.example/query",
});
const at = "2026-11-07T12:00:00Z";
const port = (
  fetch: typeof globalThis.fetch,
  over: Partial<ConstructorParameters<typeof PlannedHttp>[0]> = {},
) => new PlannedHttp({ limits, fetch, signal: new AbortController().signal, at, ...over });

it("leaves a whole generation five minutes and 1,800 requests, retries included", async () => {
  expect(limits).toMatchObject({ timeoutSec: 300, requests: 1_800, retries: 2 });
  const statuses = [503, 429, 200, 200, 200];
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response("answer", { status: statuses.shift() ?? 200 }),
  );
  const http = port(fetch, { limits: { ...limits, requests: 4 } });
  expect((await http.perform(request())).body?.toString()).toBe("answer");
  await http.perform(request());
  await expect(http.perform(request())).rejects.toThrow("GeoNet request budget exhausted");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("sends a request three times at most, and none again that was refused for good", async () => {
  const down = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  await expect(port(down).perform(request())).rejects.toThrow("GeoNet HTTP 503");
  expect(down).toHaveBeenCalledTimes(3);
  const gone = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 404 }));
  await expect(port(gone).perform(request())).rejects.toThrow("GeoNet HTTP 404");
  expect(gone).toHaveBeenCalledOnce();
});

it.each([204, 413])(
  "takes %d for an answer without a body, and archives nothing",
  async (status) => {
    const capture = vi.fn(async () => {});
    const http = port(async () => new Response(null, { status }), { capture });
    expect(await http.perform(request())).toEqual({ status, fetchedAt: at });
    expect(capture).not.toHaveBeenCalled();
    expect(http.payloadHashes).toEqual([]);
  },
);

it("caps the bytes of one answer and of all, while they arrive", async () => {
  const sized = (bytes: number) => async () => new Response("x".repeat(bytes));
  await expect(port(sized(8_000_001)).perform(request())).rejects.toThrow("byte budget");
  const http = port(sized(8_000_000));
  for (let i = 0; i < 4; i++) await http.perform(request());
  await expect(http.perform(request())).rejects.toThrow("GeoNet byte budget exhausted");
});

it("asks for the type its operation names and ends with its caller", async () => {
  const controller = new AbortController();
  const accepts: (string | null)[] = [];
  const http = port(
    async (_url, init) => {
      accepts.push(new Headers(init?.headers).get("accept"));
      return new Response("{}");
    },
    { signal: controller.signal },
  );
  await http.perform(request("detail"));
  await http.perform(request("window"));
  expect(accepts).toEqual(["application/vnd.geo+json;version=2", "application/xml"]);
  controller.abort(new Error("the feed was withdrawn"));
  await expect(http.perform(request())).rejects.toThrow("the feed was withdrawn");
  expect(accepts).toHaveLength(2);
});
