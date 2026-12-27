import { ACTOR_WELL_KNOWN_PATH } from "@openconditions/federation";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { resolveFederationSettings } from "../config.js";
import { federationPoolOptions } from "../db.js";
import { OutboxQueryError, parseOutboxQuery, parseStateQuery } from "../outbox-query.js";
import { isTrustedProxy } from "../peer-request.js";
import { build } from "../server.js";

vi.mock("@openconditions/federation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openconditions/federation")>();
  return {
    ...actual,
    loadActivePublicKeys: async () => [await actual.generateInstanceKey(new Date().toISOString())],
  };
});

const actor = {
  instanceId: "me.example.org",
  baseUrl: "https://me.example.org",
  operator: "Me",
  jurisdiction: "NL",
  coverage: {},
  license: "ODbL-1.0",
  trustTier: 1,
  capabilities: { convergenceBound: 300 },
};
const enabled = {
  OPENCONDITIONS_FEDERATION_ENABLED: "true",
  OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
  OPENCONDITIONS_INSTANCE_ID: actor.instanceId,
  OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(actor),
};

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

  it("keeps configured networks including an explicit zero prefix", () => {
    const list = proxies("192.0.2.0/24, fd00::/8");
    expect(isTrustedProxy(list, "::ffff:192.0.2.7")).toBe(true);
    expect(isTrustedProxy(list, "198.51.100.1")).toBe(false);
    expect(isTrustedProxy(list, "fd12::1")).toBe(true);
    expect(isTrustedProxy(proxies("0.0.0.0/0"), "198.51.100.1")).toBe(true);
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
    const query = async () => [];
    const sql = Object.assign(query, {
      unsafe: query,
      begin: async <T>(run: (tx: postgres.Sql) => Promise<T>) => run(sql),
    }) as unknown as postgres.Sql;
    const settings = resolveFederationSettings(enabled);
    const env = {
      ...enabled,
      OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify({
        ...actor,
        baseUrl: "https://replacement.example.org",
      }),
    };
    const app = await build({ sql, env, settings, logger: false });
    try {
      const response = await app.inject({ method: "GET", url: ACTOR_WELL_KNOWN_PATH });
      expect(response.json()).toMatchObject({ outbox: "https://me.example.org/peer/outbox" });
    } finally {
      await app.close();
    }
    await expect(
      build({ sql, env: { OPENCONDITIONS_FEDERATION_ENABLED: "true" } }),
    ).rejects.toThrow(/FEDERATION_ACTOR/);
  });
});

describe("journal and state bounding boxes", () => {
  it.each([",50,6,54", "4,  ,6,54", "4,50,\t,54", "4,50,6,"])(
    "rejects a blank coordinate in %s",
    (bbox) => {
      expect(() => parseOutboxQuery({ bbox })).toThrow(OutboxQueryError);
      expect(() => parseStateQuery({ class: "situation", bbox })).toThrow(OutboxQueryError);
    },
  );
  it("accepts a literal zero", () => {
    expect(parseOutboxQuery({ bbox: "0,50,6,54" }).filter?.bbox).toEqual([0, 50, 6, 54]);
  });
});
