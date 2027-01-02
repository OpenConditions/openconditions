import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { sha256Hex } from "@openconditions/model";
import { expect, it, vi } from "vitest";
import { createAdminServer } from "../admin/server.js";
import { CommitUnknown } from "../authority/known-commit.js";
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
    requestFingerprint: sha256Hex,
    async claimRequest() {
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

it.each(["check", "import"])("leaves an uncertain %s decision open for lookup", async (method) => {
  const token = "test".repeat(10);
  const lost = async () => {
    throw new CommitUnknown("uncertain");
  };
  const app = createAdminServer({
    instanceId: "example.org",
    token,
    operations: {
      requestFingerprint: sha256Hex,
      claimRequest: async () => undefined,
      check: lost,
      import: lost,
    } as unknown as InstanceOperations,
  });
  try {
    const file = method === "import";
    const request = "unknown-0123456789";
    const response = await app.inject({
      method: "POST",
      url: file
        ? `/admin/v1/import?actor=test&reason=fixture&request=${request}`
        : "/admin/v1/check",
      headers: {
        authorization: `Bearer ${token}`,
        "openconditions-instance": "example.org",
        "content-type": file ? "application/octet-stream" : "application/json",
      },
      payload: file ? "file" : JSON.stringify({ actor: "test", reason: "fixture", request }),
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: "internal" });
  } finally {
    await app.close();
  }
});

it("shows a slow upload as running and never shares an answer before comparing bytes", async () => {
  const request = "upload-0123456789";
  const token = "test".repeat(10);
  const headers = { authorization: `Bearer ${token}`, "openconditions-instance": "example.org" };
  const upload = vi.fn(async () => ({
    publisher: "example",
    currentUntil: "2030-01-01T00:00:00Z",
    offered: [],
    withdrawn: [],
    blocked: [],
  }));
  const app = createAdminServer({
    operations: {
      requested: async () => undefined,
      requestFingerprint: sha256Hex,
      claimRequest: async () => undefined,
      import: upload,
    } as unknown as InstanceOperations,
    instanceId: "example.org",
    token,
  });
  const body = new PassThrough();
  const post = (payload: PassThrough | Buffer) =>
    app.inject({
      method: "POST",
      url: `/admin/v1/import?actor=test&reason=fixture&request=${request}`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload,
    });
  try {
    const pending = post(body);
    body.write("first bytes");
    await expect
      .poll(async () =>
        (await app.inject({ url: `/admin/v1/attempts/${request}`, headers })).json(),
      )
      .toEqual({ state: "running" });
    expect((await post(Buffer.from("different"))).statusCode).toBe(409);
    expect(upload).not.toHaveBeenCalled();
    body.end("last bytes");
    expect((await pending).statusCode).toBe(200);
    expect(upload).toHaveBeenCalledOnce();
  } finally {
    body.end();
    await app.close();
  }
});
