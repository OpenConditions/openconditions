import { expect, it, vi } from "vitest";
import { AcquisitionPort, type AnswerStore, type PortRequest } from "../acquisition-port.js";

const limits = {
  name: "GeoNet",
  requests: 1_800,
  answerBytes: 8_000_000,
  totalBytes: 32_000_000,
  retries: 2,
};
const ACCEPT = { window: "application/xml", detail: "application/vnd.geo+json;version=2" };
const request = (operation: keyof typeof ACCEPT = "window"): PortRequest => ({
  operation,
  arguments: {},
  descriptor: { accept: ACCEPT[operation], answers: [204, 413] },
  url: "https://service.example/query",
});
const at = "2026-11-07T12:00:00.000Z";
const port = (
  fetch: typeof globalThis.fetch,
  over: Partial<ConstructorParameters<typeof AcquisitionPort>[0]> = {},
) =>
  new AcquisitionPort({
    limits,
    fetch,
    signal: new AbortController().signal,
    now: () => Date.parse(at),
    ...over,
  });

it("counts every request as sent, retries included", async () => {
  const statuses = [503, 429, 200, 200, 200];
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response("answer", { status: statuses.shift() ?? 200 }),
  );
  const http = port(fetch, { limits: { ...limits, requests: 4 } });
  expect((await http.perform(request())).body?.toString()).toBe("answer");
  await http.perform(request());
  await expect(http.perform(request())).rejects.toThrow("GeoNet: request budget exhausted");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("sends a request three times at most, and none again that was refused for good", async () => {
  const down = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  await expect(port(down).perform(request())).rejects.toThrow("GeoNet: HTTP 503");
  expect(down).toHaveBeenCalledTimes(3);
  const gone = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 404 }));
  await expect(port(gone).perform(request())).rejects.toThrow("GeoNet: HTTP 404");
  expect(gone).toHaveBeenCalledOnce();
});

it.each([204, 413])(
  "takes %d for an answer without a body, and archives nothing",
  async (status) => {
    const capture = vi.fn(async () => {});
    const http = port(async () => new Response(null, { status }), { capture });
    const answer = await http.perform(request());
    expect(answer).toMatchObject({ status, fetchedAt: at, changed: true, confirmed: true });
    expect(answer).not.toHaveProperty("body");
    expect(capture).not.toHaveBeenCalled();
  },
);

it("caps the bytes of one answer and of all, while they arrive", async () => {
  const sized = (bytes: number) => async () => new Response("x".repeat(bytes));
  await expect(port(sized(8_000_001)).perform(request())).rejects.toThrow("byte budget");
  const http = port(sized(8_000_000));
  for (let i = 0; i < 4; i++) await http.perform(request());
  await expect(http.perform(request())).rejects.toThrow("GeoNet: byte budget exhausted");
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

it("is refused for its rate only once where others pay from the same budget", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 429 }));
  const shared = port(fetch, { limits: { ...limits, sharedBudget: true } });
  await expect(shared.perform(request())).rejects.toThrow("GeoNet: HTTP 429");
  expect(fetch).toHaveBeenCalledOnce();
});

it("archives each body as received, under its URL without what is secret in it", async () => {
  const captured: string[] = [];
  const capture = async ({ url }: { url: string }, body: Buffer) => {
    captured.push(`${url} ${body}`);
  };
  const redact = (text: string) => text.replace("s3cret", "***");
  const http = port(async () => new Response("answer"), { capture, redact });
  await http.perform({ ...request(), url: "https://service.example/s3cret/query" });
  expect(captured).toEqual(["https://service.example/***/query answer"]);
});

it("has a store keep only what was read, and lets go of it however a round ends", async () => {
  const kept = vi.fn(async () => {});
  const release = vi.fn(async () => {});
  const held = { body: Buffer.from("held"), etag: '"1"', acquiredAt: 0 };
  const store: AnswerStore = {
    hold: async ({ operation }) => ({ answer: held, stands: operation === "detail" }),
    keep: kept,
    release,
  };
  const asked: (string | null)[] = [];
  const http = port(
    async (_url, init) => {
      asked.push(new Headers(init?.headers).get("if-none-match"));
      return new Response(null, { status: 304 });
    },
    { store },
  );
  const stood = await http.perform(request("detail"));
  const confirmed = await http.perform(request("window"));
  expect(asked).toEqual(['"1"']);
  expect(stood).toMatchObject({ changed: false, confirmed: false });
  expect(stood.fetchedAt).toBe(new Date(0).toISOString());
  expect(confirmed).toMatchObject({ body: held.body, changed: false, confirmed: true });
  const read = { receipt: 0 };
  await http.settle([{ request: confirmed.request, read }, { request: stood.request }]);
  expect(kept).toHaveBeenCalledExactlyOnceWith(confirmed.request, read, held);
  kept.mockRejectedValueOnce(new Error("the store is full"));
  await expect(http.settle([{ request: stood.request, read }])).rejects.toThrow("full");
  expect(release).toHaveBeenCalledTimes(2);
});
