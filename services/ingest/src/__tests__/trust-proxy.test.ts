import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerScope } from "../api/scope.js";
import { RateLimiter, registerRateLimit } from "../rate-limit.js";
import { createTrustProxy } from "../trust-proxy.js";

describe("createTrustProxy", () => {
  it("trusts a single private or loopback proxy by default", () => {
    const trustProxy = createTrustProxy(undefined);

    expect(trustProxy("127.0.0.1", 0)).toBe(true);
    expect(trustProxy("172.18.0.2", 0)).toBe(true);
    expect(trustProxy("fd00::2", 0)).toBe(true);
  });

  it("does not trust public peers", () => {
    const trustProxy = createTrustProxy(undefined);

    expect(trustProxy("203.0.113.10", 0)).toBe(false);
  });

  it("never trusts forwarded addresses beyond the immediate proxy", () => {
    const trustProxy = createTrustProxy(undefined);

    expect(trustProxy("172.18.0.2", 1)).toBe(false);
  });

  it("supports an explicit comma-separated address allowlist", () => {
    const trustProxy = createTrustProxy(" 192.0.2.0/24, 2001:db8::/32 ");

    expect(trustProxy("192.0.2.10", 0)).toBe(true);
    expect(trustProxy("2001:db8::10", 0)).toBe(true);
    expect(trustProxy("172.18.0.2", 0)).toBe(false);
  });

  it("fails closed when configured with an empty allowlist", () => {
    const trustProxy = createTrustProxy("  , ");

    expect(trustProxy("127.0.0.1", 0)).toBe(false);
  });

  it("rejects invalid proxy ranges at startup", () => {
    expect(() => createTrustProxy("not-an-address")).toThrow(/invalid IP address/);
  });
});

describe("createTrustProxy with a proxy chain", () => {
  // The CDN's ranges; the reverse proxy next to the service is on 172.18.0.0/16.
  const CDN = "198.51.100.0/24, 2001:db8:cd::/48";
  const PROXY = "172.18.0.2";

  /** The client address the service sees for a connection from `peer`. */
  async function clientOf(peer: string, forwarded: string, chain: string | undefined = CDN) {
    const app = Fastify({ trustProxy: createTrustProxy(undefined, chain) });
    app.get("/", async (req) => req.ip);
    try {
      const res = await app.inject({
        method: "GET",
        url: "/",
        remoteAddress: peer,
        headers: { "x-forwarded-for": forwarded },
      });
      return res.body;
    } finally {
      await app.close();
    }
  }

  it.each([
    ["one hop", "203.0.113.1", "203.0.113.1"],
    ["two trusted hops", "203.0.113.1, 198.51.100.7", "203.0.113.1"],
    ["three trusted hops", "203.0.113.1, 198.51.100.7, 198.51.100.8", "203.0.113.1"],
    ["IPv6", "2001:db8:1::1, 2001:db8:cd::7", "2001:db8:1::1"],
    ["an IPv4-mapped proxy", "203.0.113.1, ::ffff:198.51.100.7", "203.0.113.1"],
    ["entries the client added", "192.0.2.9, 203.0.113.1, 198.51.100.7", "203.0.113.1"],
    [
      "a proxy address the client claims",
      "192.0.2.9, 198.51.100.9, 203.0.113.1, 198.51.100.7",
      "203.0.113.1",
    ],
    ["an unnamed proxy in the middle", "203.0.113.1, 192.0.2.66, 198.51.100.7", "192.0.2.66"],
    ["a malformed entry in the middle", "203.0.113.1, unknown, 198.51.100.7", "unknown"],
  ])("resolves %s", async (_case, forwarded, client) => {
    expect(await clientOf(PROXY, forwarded)).toBe(client);
  });

  it("ignores the header of a connection that skips the reverse proxy", async () => {
    expect(await clientOf("203.0.113.1", "192.0.2.9")).toBe("203.0.113.1");
    // The chain's own proxies are trusted behind the first hop, not as it.
    expect(await clientOf("198.51.100.7", "192.0.2.9")).toBe("198.51.100.7");
  });

  it("does not apply the private default ranges beyond the first hop", async () => {
    expect(await clientOf(PROXY, "192.0.2.9, 10.0.0.5")).toBe("10.0.0.5");
    expect(await clientOf(PROXY, "192.0.2.9, 10.0.0.5, 198.51.100.7")).toBe("10.0.0.5");
  });

  it("keeps the one-hop rule with an empty chain", async () => {
    expect(await clientOf(PROXY, "203.0.113.1, 198.51.100.7", " ")).toBe("198.51.100.7");
  });

  it.each(["2", "true", "uniquelocal", "0.0.0.0/0", "::/0"])(
    "rejects %s as a chain at startup",
    (chain) => {
      expect(() => createTrustProxy(undefined, chain)).toThrow(/TRUST_PROXY_CHAIN_CIDRS: entry #1/);
    },
  );

  it.each(["primary", "heavy"])(
    "refuses a universal chain before %s takes database locks",
    (role) => {
      const result = spawnSync(
        process.execPath,
        [resolve(import.meta.dirname, "../../dist/index.js")],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
            OPENCONDITIONS_INSTANCE_ID: "proxy.example.org",
            OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
            OPENCONDITIONS_INGEST_ROLE: role,
            OPENCONDITIONS_INGEST_FEEDS: "de-bw-mobidata-parking",
            OPENCONDITIONS_INGEST_WORKER_FEEDS: "de-bw-mobidata-parking",
            TRUST_PROXY_CHAIN_CIDRS: "0.0.0.0/1,128.0.0.0/1",
          },
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/TRUST_PROXY_CHAIN_CIDRS: .*trust every address/);
      expect(result.stderr).not.toContain("ECONNREFUSED");
    },
  );

  it("limits clients behind one chain separately, whatever else they send", async () => {
    const app = Fastify({ trustProxy: createTrustProxy(undefined, CDN) });
    registerScope(app, undefined);
    registerRateLimit(app, new RateLimiter({ max: 1, windowMs: 60_000, now: () => 0 }));
    app.get("/situations", async () => ({ records: [] }));
    const read = async (forwarded: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/situations",
          remoteAddress: PROXY,
          headers: { "x-forwarded-for": forwarded },
        })
      ).statusCode;
    try {
      expect(await read("203.0.113.1, 198.51.100.7")).toBe(200);
      expect(await read("203.0.113.2, 198.51.100.7")).toBe(200);
      expect(await read("203.0.113.1, 198.51.100.7")).toBe(429);
      expect(await read("192.0.2.9, 203.0.113.1, 198.51.100.7")).toBe(429);
      expect(await read("203.0.113.3, unknown, 198.51.100.7")).toBe(200);
      expect(await read("203.0.113.4, 192.0.2.1:50000, 198.51.100.8")).toBe(429);
      expect(await read("192.0.2.1:50001, 198.51.100.7")).toBe(429);
      expect(await read("203.0.113.3, 198.51.100.7")).toBe(200);
      expect(await read("::ffff:cb00:7101, 198.51.100.7")).toBe(429);
    } finally {
      await app.close();
    }
  });
});
