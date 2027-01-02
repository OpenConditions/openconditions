import { isTrustedProxy } from "@openconditions/core/server";
import {
  ACTOR_WELL_KNOWN_PATH,
  createInMemoryRateLimiter,
  generateInstanceKey,
} from "@openconditions/federation";
import { stubSql } from "@openconditions/test-database/openapi";
import { describe, expect, it, vi } from "vitest";
import { resolveFederationSettings } from "../config.js";
import { federationPoolOptions } from "../db.js";
import { OutboxQueryError, parseOutboxQuery } from "../outbox-query.js";
import { PeerBook } from "../peer-book.js";
import { build } from "../server.js";
import { peerSettingsEnv } from "./actor-fixtures.js";
import { signed } from "./signed-requests.js";

vi.mock("@openconditions/federation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openconditions/federation")>();
  return {
    ...actual,
    // The stubbed database keeps nothing.
    databaseNonceStore: () => new actual.InMemoryNonceStore(),
    loadActivePublicKeys: async () => [await actual.generateInstanceKey(new Date().toISOString())],
  };
});

const enabled = peerSettingsEnv();

describe("federation startup", () => {
  const proxies = (value: string) =>
    resolveFederationSettings({
      ...enabled,
      OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES: value,
    }).trustedProxies!;

  it.each([
    "192.0.2.1/",
    "fd00::/8/",
    "192.0.2.0/24/8",
    "fd00::/ 8",
    "192.0.2.0/0x10",
    "fd00::/+8",
  ])("rejects malformed proxy subnet %s", (subnet) => {
    expect(() => proxies(`127.0.0.1, ${subnet}`)).toThrow(/TRUSTED_PROXIES: entry #2/);
  });

  it("keeps the configured networks, and none that names everyone", () => {
    const list = proxies("192.0.2.0/24, fd00::/8");
    expect(isTrustedProxy(list, "::ffff:192.0.2.7")).toBe(true);
    expect(isTrustedProxy(list, "198.51.100.1")).toBe(false);
    expect(isTrustedProxy(list, "fd12::1")).toBe(true);
    for (const everyone of ["0.0.0.0/0", "::/0", "0.0.0.0/1, 128.0.0.0/1"]) {
      expect(() => proxies(everyone)).toThrow(/TRUSTED_PROXIES: .*trust every address/);
    }
  });

  it("takes a certificate from a header only with the proxy named that sets it", () => {
    const env = {
      ...enabled,
      OPENCONDITIONS_FEDERATION_CLIENT_CERT_HEADER: "X-Client-Cert-Sha256",
    };
    for (const none of [undefined, "", " , "]) {
      expect(() =>
        resolveFederationSettings({ ...env, OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES: none }),
      ).toThrow(/CLIENT_CERT_HEADER needs OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES/);
    }
    expect(
      resolveFederationSettings({ ...env, OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES: "10.0.0.2" })
        .clientCertHeader,
    ).toBe("x-client-cert-sha256");
  });

  it("names the pool setting before an impossible array length reaches postgres", () => {
    expect(() => federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: "4294967296" })).toThrow(
      /OPENCONDITIONS_DB_POOL_MAX/,
    );
    expect(federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: " 4294967295 " }).max).toBe(
      4294967295,
    );
  });

  it("keeps HTTP on the actor snapshot taken before the boot wait", async () => {
    const sql = stubSql();
    const settings = resolveFederationSettings(enabled);
    const env = {
      ...enabled,
      OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify({
        ...settings.actor,
        baseUrl: "https://replacement.example.org",
      }),
    };
    const app = await build({ sql, env, settings, logger: false });
    try {
      const response = await app.inject({ method: "GET", url: ACTOR_WELL_KNOWN_PATH });
      expect(response.json()).toMatchObject({ outbox: "https://me.example.org/peer/outbox" });
      expect(app.server.requestTimeout).toBe(30_000);
    } finally {
      await app.close();
    }
    await expect(
      build({ sql, env: { OPENCONDITIONS_FEDERATION_ENABLED: "true" } }),
    ).rejects.toThrow(/FEDERATION_ACTOR/);
  });
});

describe("the outbox bounding box", () => {
  it.each([",50,6,54", "4,  ,6,54", "4,50,\t,54", "4,50,6,"])(
    "rejects a blank coordinate in %s",
    (bbox) => {
      expect(() => parseOutboxQuery({ bbox })).toThrow(OutboxQueryError);
    },
  );
  it.each(["-181,50,6,54", "4,50,181,54", "4,-91,6,54", "4,50,6,91", "6,50,4,54", "4,54,6,50"])(
    "refuses %s, which is no box on the map",
    (bbox) => {
      expect(() => parseOutboxQuery({ bbox })).toThrow(OutboxQueryError);
    },
  );
  it("takes the whole map and a single point", () => {
    for (const bbox of ["-180,-90,180,90", "4,50,4,50"])
      expect(parseOutboxQuery({ bbox }).filter?.bbox).toEqual(bbox.split(",").map(Number));
  });
  it("accepts a literal zero", () => {
    expect(parseOutboxQuery({ bbox: "0,50,6,54" }).filter?.bbox).toEqual([0, 50, 6, 54]);
  });
});

it("debits pages and controls apart, one a signed request, and says when to come back", async () => {
  const now = "2026-07-01T10:00:00Z";
  const key = await generateInstanceKey(now);
  const peers = new PeerBook([
    {
      instanceId: "peer.example.org",
      actorUrl: "https://peer.example.org/actor",
      pinnedKeys: [key.keyId],
      trustTier: 1,
    },
  ]);
  const app = await build({
    sql: stubSql(),
    peers,
    env: enabled,
    logger: false,
    now: () => now,
    rateLimiter: createInMemoryRateLimiter({
      policyForTier: (tier) => ({
        read: tier === 1 ? 2 : 1,
        walk: 1,
        control: tier === 1 ? 2 : 1,
      }),
    }),
  });
  const requests = [
    { url: "/peer/current", error: "read rate limit exceeded" },
    { url: "/peer/events", error: "read rate limit exceeded" },
    { url: "/peer/controls", error: "control rate limit exceeded" },
    { url: "/peer/checks", error: "control rate limit exceeded" },
  ] as const;
  const read = async ({ url }: (typeof requests)[number]) =>
    app.inject({
      method: "POST",
      url,
      ...(await signed(key, "POST", url, {}, "https://me.example.org", now)),
    });
  try {
    // These signed malformed reads reach validation after one debit each.
    for (const request of requests) expect((await read(request)).statusCode).toBe(400);
    for (const request of requests) {
      const response = await read(request);
      expect(response.statusCode).toBe(429);
      expect(response.headers["retry-after"]).toBe("60");
      expect(response.headers["federation-reason"]).toBe("rate-limited");
      expect(response.json()).toEqual({ error: request.error, retryAfterSec: 60 });
    }
  } finally {
    await app.close();
  }
});
