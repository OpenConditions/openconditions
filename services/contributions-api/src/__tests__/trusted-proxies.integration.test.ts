import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ATTESTER_POLICY } from "../attester/policy.js";
import { build } from "../server.js";
import { INSTANCE } from "./crowd-fixtures.integration.js";

/** The enrollment limit's client address behind reverse proxies. */

const BASE_ENV = {
  OPENCONDITIONS_GRANT_SECRET: "trusted-proxies-test-secret",
  OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
  OPENCONDITIONS_INSTANCE_ID: INSTANCE,
};
const PROXY = "172.18.0.2";
const CHAIN = `${PROXY}, 198.51.100.0/24`;
const LIMIT = ATTESTER_POLICY.enrollRateLimitPerMinute;

let db: TestDatabase;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  for (const app of apps.splice(0)) await app.close();
  await db?.close();
}, 30_000);

async function app(
  proxies: string | undefined,
  logger: Parameters<typeof build>[0]["logger"] = false,
): Promise<FastifyInstance> {
  const env = { ...BASE_ENV, OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES: proxies };
  const built = await build({ sql: db.sql, env, logger });
  apps.push(built);
  return built;
}

/** A logger that keeps the warnings about the forwarded header in `lines`. */
const proxyWarnings = (lines: string[]) => ({
  level: "warn",
  stream: {
    write: (line: string) => {
      if (line.includes("X-Forwarded-For")) lines.push(line);
    },
  },
});

/** One empty enrollment: 400 when admitted, 429 when limited. */
async function enroll(server: FastifyInstance, forwarded: string, remoteAddress = PROXY) {
  const res = await server.inject({
    method: "POST",
    url: "/contrib/enroll",
    payload: {},
    remoteAddress,
    headers: { "x-forwarded-for": forwarded },
  });
  return res.statusCode;
}

async function exhaust(server: FastifyInstance, forwarded: string, remoteAddress = PROXY) {
  for (let i = 0; i < LIMIT; i++) {
    expect(await enroll(server, forwarded, remoteAddress)).toBe(400);
  }
}

describe("the enrollment limit behind reverse proxies", () => {
  it("counts each client behind the named proxies, whatever else it sends", async () => {
    const server = await app(CHAIN);
    await exhaust(server, "203.0.113.1, 198.51.100.7");
    expect(await enroll(server, "203.0.113.1, 198.51.100.8")).toBe(429);
    expect(await enroll(server, "192.0.2.9, 203.0.113.1, 198.51.100.7")).toBe(429);
    expect(await enroll(server, "203.0.113.2, 198.51.100.7")).toBe(400);
  });

  it("ignores the header of a connection that skips the proxies", async () => {
    const server = await app(CHAIN);
    await exhaust(server, "203.0.113.1", "192.0.2.50");
    expect(await enroll(server, "203.0.113.2", "192.0.2.50")).toBe(429);
  });

  it("trusts no proxy by default", async () => {
    const server = await app(undefined);
    await exhaust(server, "203.0.113.1");
    expect(await enroll(server, "203.0.113.2")).toBe(429);
  });

  it.each([
    ["no proxy is named", undefined, PROXY],
    ["another proxy is named", "172.18.0.9", PROXY],
    ["a client sends the header itself", CHAIN, "192.0.2.50"],
  ])(
    "says the header was ignored when %s, at most every ten minutes",
    async (_case, proxies, peer) => {
      const lines: string[] = [];
      const server = await app(proxies, proxyWarnings(lines));
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        await enroll(server, "203.0.113.1", peer);
        await enroll(server, "203.0.113.2", peer);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("X-Forwarded-For was ignored");
        expect(lines[0]).toContain("OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES");
        expect(lines[0]).not.toContain("203.0.113");
        expect(lines[0]).not.toContain(peer);
        clock.mockReturnValue(start + 10 * 60_000);
        await enroll(server, "203.0.113.1", peer);
        expect(lines).toHaveLength(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("does not warn when a named proxy sends the header", async () => {
    const lines: string[] = [];
    const server = await app(CHAIN, proxyWarnings(lines));
    expect(await enroll(server, "203.0.113.1, 198.51.100.7")).toBe(400);
    expect(lines).toEqual([]);
  });

  it.each(["1", "uniquelocal", "0.0.0.0/0"])("refuses to start with %s", async (proxies) => {
    await expect(app(proxies)).rejects.toThrow(
      /OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES: entry #1/,
    );
  });
});
