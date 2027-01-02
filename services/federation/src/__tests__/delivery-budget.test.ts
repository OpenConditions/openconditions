import {
  generateInstanceKey,
  InMemoryNonceStore,
  type ProductsPage,
} from "@openconditions/federation";
import { productionRegistry } from "@openconditions/model-registry";
import { stubSql } from "@openconditions/test-database/openapi";
import Fastify from "fastify";
import type postgres from "postgres";
import { expect, it, vi } from "vitest";
import { PeerPull } from "../peer-pull.js";
import { sendSigned } from "../signed-read.js";
import { signed } from "./signed-requests.js";

vi.mock("@openconditions/federation", async (original) => ({
  ...(await original<typeof import("@openconditions/federation")>()),
  loadPeerVersions: async () => ["0.4"],
}));

it("distinguishes a spent day from a response one byte over the full allowance", async () => {
  const app = Fastify();
  const baseUrl = "https://a.example.org";
  const path = "/peer/products";
  const key = await generateInstanceKey(new Date().toISOString());
  const message: ProductsPage = {
    type: "ProductsPage",
    protocol: "0.4",
    origin: "a.example.org",
    audience: "b.example.org",
    history: { epoch: crypto.randomUUID(), startedAt: new Date().toISOString() },
    products: [
      {
        source: "de-events",
        aliases: [],
        product: "events",
        operator: "München",
        license: "CC0-1.0",
        cadenceSec: 120,
        classes: ["situation"],
        events: ["situation"],
      },
    ],
  };
  const bytes = Buffer.byteLength(JSON.stringify(message));
  // Both reservations failed. At the exact limit only today's earlier traffic stood in the way.
  let ceiling = bytes;
  const sql = (async () => [
    { booked: false, ceiling, retry_after_sec: 17 },
  ]) as unknown as postgres.Sql;
  const ctx = { sql, baseUrl, signingKey: async () => key };
  app.post(path, (req, reply) => sendSigned(ctx, req, reply, 200, message, async () => true));
  const request = {
    type: "ProductsRequest",
    protocol: "0.4",
    origin: message.origin,
    audience: message.audience,
  };
  const ask = async () =>
    app.inject({
      method: "POST",
      url: path,
      ...(await signed(key, "POST", path, request, baseUrl)),
    });
  try {
    const spent = await ask();
    expect(spent.statusCode).toBe(429);
    expect(spent.headers["federation-reason"]).toBe("delivery-day-spent");
    expect(spent.headers["retry-after"]).toBe("17");
    expect(spent.json().error).toContain("UTC");

    ceiling--;
    const refused = await ask();
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["federation-reason"]).toBe("delivery-too-large");
    expect(refused.headers["retry-after"]).toBeUndefined();
    expect(refused.json().error).toContain("peer-egress");
    expect(refused.json().error).toContain(String(bytes));
    expect(refused.body).not.toContain("München");
  } finally {
    await app.close();
  }
});

it("reports an impossible grant batch once and respects a later UTC reset hint", async () => {
  let time = Date.now();
  const now = () => new Date(time).toISOString();
  const key = await generateInstanceKey(now());
  const peer = {
    instanceId: "a.example.org",
    actorUrl: "https://a.example.org/actor",
    trustTier: 1 as const,
    pinnedKeys: [key.keyId],
  };
  const warnings: string[] = [];
  let headers: Record<string, string> = { "Federation-Reason": "delivery-too-large" };
  const pull = new PeerPull(
    {
      sql: stubSql(),
      registry: productionRegistry(),
      localInstanceId: "b.example.org",
      signingKey: async () => key,
      fetchImpl: async () => new Response(null, { status: 429, headers }),
      nonceStore: new InMemoryNonceStore(),
      now,
      log: { info: () => {}, warn: (line) => warnings.push(line) },
    },
    [{ selection: { source: "de-events", coverage: { situation: "current" } } }],
  );
  expect(await pull.round(peer)).toBe(600_000);
  time += 600_000;
  expect(await pull.round(peer)).toBe(600_000);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(peer.instanceId);
  expect(warnings[0]).toContain("peer-egress");
  headers = { "Federation-Reason": "delivery-day-spent", "Retry-After": "17" };
  time += 600_000;
  expect(await pull.round(peer)).toBe(17_000);
});
