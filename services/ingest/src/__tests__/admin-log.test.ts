import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createAdminServer } from "../admin/server.js";
import type { InstanceOperations } from "../instance/operations.js";

const TOKEN = "management-".padEnd(40, "m");
let app: FastifyInstance | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
});

it("logs the operation, who asked as recorded and the outcome, and never an address or what was sent", async () => {
  const lines: string[] = [];
  for (const level of ["info", "log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...said) => void lines.push(said.join(" ")));
  }
  const pause = vi.fn(
    async (_ids: string[], { actor, reason }: { actor: string; reason: string }) => ({
      id: 1,
      at: "2026-12-31T00:00:00.000Z",
      actor,
      reason,
      action: "configure",
      baseRevision: 1,
      revision: 2,
      outcome: "committed",
      review: {},
      result: {},
    }),
  );
  app = createAdminServer({
    operations: { pause } as unknown as InstanceOperations,
    instanceId: "test.example.org",
    token: TOKEN,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const ask = (body: object, token = TOKEN) =>
    fetch(`http://127.0.0.1:${port}/admin/v1/pause`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "openconditions-instance": "test.example.org",
      },
      body: JSON.stringify(body),
    }).then(({ status }) => status);
  const who = { actor: "alex\n[ingest] forged", reason: "a private reason", ids: ["xx-feed"] };
  expect(await ask(who)).toBe(200);
  expect(await ask({ ...who, ids: 7 })).toBe(400);
  expect(await ask(who, "wrong")).toBe(401);
  await vi.waitFor(() =>
    expect(lines.filter((line) => line.includes("[admin]"))).toEqual([
      expect.stringMatching(/\[admin\] \w+ by api:alex \[ingest\] forged: done \(200\)$/),
      expect.stringMatching(/\[admin\] \w+: refused \(400\)$/),
      expect.stringMatching(/\[admin\] \w+: refused \(401\)$/),
    ]),
  );
  const all = lines.join("\n");
  for (const secret of [
    "127.0.0.1",
    "::1",
    "::ffff",
    "private reason",
    "xx-feed",
    TOKEN,
    "wrong",
  ]) {
    expect(all).not.toContain(secret);
  }
});
