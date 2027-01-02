import { expect, test, vi } from "vitest";
import { acquisitionBudget } from "./acquisition-budget.js";

test("counts requests across roles and refuses before opening the excess socket", async () => {
  const fetch = vi.fn(async () => new Response("ok"));
  const b = acquisitionBudget({ requests: 1, bytes: 4, deadlineSec: 30 });
  const send = b.metered(fetch);
  try {
    await (await send("https://example.org/a")).text();
    await expect(send("https://example.org/b")).rejects.toThrow("request budget");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(() => b.check()).toThrow("request budget");
  } finally {
    b.close();
  }
});
test("shares one count between the clients it is laid over", async () => {
  const b = acquisitionBudget({ requests: 2, bytes: 3, deadlineSec: 30 });
  const clients = ["certificate", "browser"].map((body) =>
    b.metered(async () => new Response(body)),
  );
  try {
    await expect((await clients[0]!("https://example.org/a")).text()).rejects.toThrow(
      "byte budget",
    );
    await expect(clients[1]!("https://example.org/b")).rejects.toThrow("byte budget");
  } finally {
    b.close();
  }
});
test("counts streamed bytes cumulatively even when length headers lie", async () => {
  const b = acquisitionBudget({ requests: 4, bytes: 3, deadlineSec: 30 });
  const send = b.metered(async () => new Response("xx"));
  try {
    await (await send("https://example.org/a")).text();
    await expect((await send("https://example.org/b")).text()).rejects.toThrow("byte budget");
    expect(() => b.check()).toThrow("byte budget");
  } finally {
    b.close();
  }
});
test("deadline cancels in-flight I/O and remains fatal after a caught failure", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      }),
  );
  const b = acquisitionBudget({ requests: 4, bytes: 100, deadlineSec: 1 });
  const send = b.metered(fetch);
  const pending = expect(send("https://example.org/a")).rejects.toThrow("deadline");
  await vi.advanceTimersByTimeAsync(1000);
  await pending;
  expect(() => b.check()).toThrow("deadline");
  b.close();
  vi.useRealTimers();
});

test("parent cancellation prevents subsequent requests", async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () => new Response("ok"));
  const b = acquisitionBudget({ requests: 5, bytes: 100, deadlineSec: 30 }, controller.signal);
  const send = b.metered(fetch);
  try {
    controller.abort(new Error("scheduler stop"));
    await expect(send("https://example.org/a")).rejects.toThrow("scheduler stop");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    b.close();
  }
});

test("gives up an answer that comes as the budget ends", async () => {
  const parent = new AbortController();
  const cancelled = vi.fn();
  const b = acquisitionBudget({ requests: 5, bytes: 100, deadlineSec: 30 }, parent.signal);
  const send = b.metered(async () => {
    parent.abort(new Error("the feed was paused"));
    return new Response(new ReadableStream({ cancel: cancelled }));
  });
  await expect(send("https://example.org/a")).rejects.toThrow("the feed was paused");
  expect(cancelled).toHaveBeenCalledOnce();
  b.close();
});
test.each([
  ["its deadline", { requests: 4, bytes: 100, deadlineSec: 1 }, "deadline"],
  ["its bytes", { requests: 4, bytes: 3, deadlineSec: 30 }, "byte budget"],
] as const)("a request let go for good is counted, and outlasts %s", async (_what, limits, why) => {
  vi.useFakeTimers();
  const b = acquisitionBudget(limits);
  const own = new AbortController();
  const fetch = vi.fn(async (_input: unknown, _init?: RequestInit) => {
    await vi.advanceTimersByTimeAsync(2_000);
    return new Response("a token");
  });
  try {
    const send = b.metered(fetch, true);
    const res = await send("https://example.org/token", { signal: own.signal });
    expect(await res.text()).toBe("a token");
    expect(fetch.mock.calls[0]![1]!.signal).toBe(own.signal);
    await expect(b.metered(fetch)("https://example.org/data")).rejects.toThrow(why);
    await expect(send("https://example.org/token")).rejects.toThrow(why);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    b.close();
    vi.useRealTimers();
  }
});
