import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { createAdminServer } from "../admin/server.js";
import type { InstanceOperations } from "../instance/operations.js";

it("reserves one intake across uploads and checks until disconnect cancels the download", async () => {
  const token = "test".repeat(10);
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let stopped!: () => void;
  const stoppedPromise = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const summary = {
    publisher: "example",
    currentUntil: "2030-01-01T00:00:00Z",
    offered: [],
    withdrawn: [],
    blocked: [],
  };
  let calls = 0;
  const operations = {
    async check(_who: unknown, signal: AbortSignal) {
      if (++calls > 1) return summary;
      started();
      if (!signal) throw new Error("no cancellation signal");
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      stopped();
      return summary;
    },
    async import() {
      return summary;
    },
    async requested() {
      return undefined;
    },
  };
  const app = createAdminServer({
    operations: operations as unknown as InstanceOperations,
    instanceId: "example.org",
    token,
  });
  const stop = new AbortController();
  try {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const post = async (file: boolean, signal?: AbortSignal) => {
      const response = await fetch(
        `http://127.0.0.1:${port}/admin/v1/${file ? "import?actor=test&reason=fixture" : "check"}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "openconditions-instance": "example.org",
            "content-type": file ? "application/octet-stream" : "application/json",
          },
          body: file
            ? "bundle"
            : JSON.stringify({ actor: "test", reason: "fixture", request: crypto.randomUUID() }),
          ...(signal ? { signal } : {}),
        },
      );
      return response.status;
    };
    const first = post(false, stop.signal).catch(() => undefined);
    await startedPromise;
    expect(await post(false)).toBe(409);
    expect(await post(true)).toBe(409);
    stop.abort();
    await first;
    await stoppedPromise;
    expect(await post(true)).toBe(200);
    expect(await post(false)).toBe(200);
  } finally {
    stop.abort();
    await app.close();
  }
});
