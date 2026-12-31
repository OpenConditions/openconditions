import {
  FEDERATION_PROTOCOL_VERSION,
  generateInstanceKey,
  type InstanceKey,
  type MtlsContext,
  storePeerVersions,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type { FastifyRequest } from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../server.js";
import { routeActor } from "./actor-fixtures.js";
import { holdGrant, pageOf, peerSituation, registry, shownSituations } from "./record-fixtures.js";
import { signed } from "./signed-requests.js";

let db: TestDatabase;
let sql: postgres.Sql;
let mtlsPeer: InstanceKey;
let plainPeer: InstanceKey;

const ARCHIVE_URL = "https://conditions.example.org/archive";
/** What the peer without mutual TLS is the origin of. */
const PLAIN_SOURCE = "nl-rws";
const PINNED_FINGERPRINT = "AA:BB:CC:DD";

const ACTOR_CONFIG = routeActor();

/** The request for what a peer could be granted, as `audience` asks it. */
const productsRequest = (audience: string) => ({
  type: "ProductsRequest",
  protocol: FEDERATION_PROTOCOL_VERSION,
  origin: ACTOR_CONFIG.instanceId,
  audience,
});

let enabledEnv: Record<string, string>;

/**
 * Simulates the TLS layer's verdict from a test header, since `app.inject` has
 * no real TLS socket: `x-test-cert: authorized` presents a matching cert,
 * `bad-fp` an authorized cert with an unpinned fingerprint, `unauthorized` an
 * unverified cert; absent → no client cert at all.
 */
function mtlsContextFor(req: FastifyRequest): MtlsContext | undefined {
  const header = req.headers["x-test-cert"];
  if (header === "authorized") return { authorized: true, fingerprint: PINNED_FINGERPRINT };
  if (header === "bad-fp") return { authorized: true, fingerprint: "99:99:99:99" };
  if (header === "unauthorized") return { authorized: false, fingerprint: PINNED_FINGERPRINT };
  return undefined;
}

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;

  const now = new Date().toISOString();
  mtlsPeer = await generateInstanceKey(now);
  plainPeer = await generateInstanceKey(now);
  await holdGrant(sql, "peer-mtls", "nl-ndw-events");
  await holdGrant(sql, "peer-plain", PLAIN_SOURCE);
  await storePeerVersions(sql, "peer-mtls", schemaVersions(registry), now);
  await storePeerVersions(sql, "peer-plain", schemaVersions(registry), now);

  enabledEnv = {
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: ACTOR_CONFIG.instanceId,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(ACTOR_CONFIG),
    OPENCONDITIONS_FEDERATION_ARCHIVE_URL: ARCHIVE_URL,
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([
      {
        instanceId: "peer-mtls",
        actorUrl: "https://a.example.net/.well-known/openconditions/actor.json",
        trustTier: 1,
        pinnedKeys: [mtlsPeer.keyId],
        mtlsRequired: true,
        mtlsFingerprints: [PINNED_FINGERPRINT],
      },
      {
        instanceId: "peer-plain",
        actorUrl: "https://b.example.net/.well-known/openconditions/actor.json",
        trustTier: 1,
        pinnedKeys: [plainPeer.keyId],
      },
    ]),
  };
});

afterAll(async () => {
  await db?.close();
}, 30_000);

const rejectedCertificates = [
  { cert: undefined, reason: "mtls-required", local: "m1", txid: "100" },
  { cert: "unauthorized", reason: "mtls-required", local: "m2", txid: "110" },
  { cert: "bad-fp", reason: "mtls-fingerprint-mismatch", local: "m3", txid: "120" },
];

describe("POST /peer/inbox — the optional mTLS gate under RFC 9421 signing", () => {
  it.each(rejectedCertificates)(
    "rejects a signed page with client certificate $cert ($reason)",
    async ({ cert, reason, local, txid }) => {
      const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
      try {
        const page = pageOf([{ seq: 1, txid, record: peerSituation("peer-mtls", local) }]);
        const req = await signed(mtlsPeer, "POST", "/peer/inbox", page);
        const res = await app.inject({
          method: "POST",
          url: "/peer/inbox",
          headers: cert === undefined ? req.headers : { ...req.headers, "x-test-cert": cert },
          payload: req.payload,
        });
        expect(res.statusCode).toBe(403);
        expect(res.headers["federation-reason"]).toBe(reason);
        expect(await countRows(local)).toBe(0);
      } finally {
        await app.close();
      }
    },
    30_000,
  );

  it("accepts a validly-signed mtlsRequired peer presenting an authorized, pinned cert", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const page = pageOf([
        {
          seq: 1,
          txid: "130",
          record: peerSituation("peer-mtls", "m4"),
        },
      ]);
      const req = await signed(mtlsPeer, "POST", "/peer/inbox", page);
      const res = await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: { ...req.headers, "x-test-cert": "authorized" },
        payload: req.payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().landed).toBe(1);
      expect(await countRows("m4")).toBe(1);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("keeps RFC 9421 signing mandatory: a mtlsRequired peer with a valid cert but a BAD signature is still 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const page = pageOf([
        {
          seq: 1,
          txid: "140",
          record: peerSituation("peer-mtls", "m5"),
        },
      ]);
      const req = await signed(mtlsPeer, "POST", "/peer/inbox", page);
      const res = await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: { ...req.headers, "x-test-cert": "authorized" },
        // Tampered body → the signature no longer verifies; mTLS must not rescue it.
        payload: Buffer.from(JSON.stringify({ ...page, tampered: true })),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).not.toMatch(/^mtls-/);
      expect(await countRows("m5")).toBe(0);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("leaves a non-mTLS peer unaffected: a valid signature alone passes with no client cert", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const page = pageOf([
        {
          seq: 1,
          txid: "150",
          record: peerSituation("peer-plain", "p1", 1, PLAIN_SOURCE),
        },
      ]);
      const req = await signed(plainPeer, "POST", "/peer/inbox", page);
      const res = await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: req.headers,
        payload: req.payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().landed).toBe(1);
      expect(await countRows("p1", PLAIN_SOURCE)).toBe(1);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe.each([
  ["GET", "/peer/outbox"],
  ["POST", "/peer/products"],
] as const)("%s %s — proxy-aware mTLS", (method, path) => {
  /** The route's request as `peer` signs it. */
  const ask = (peer: InstanceKey, subscriber: string) =>
    signed(peer, method, path, method === "POST" ? productsRequest(subscriber) : undefined);

  it("accepts a validly-signed mtlsRequired peer presenting an authorized, pinned cert", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const req = await ask(mtlsPeer, "peer-mtls");
      const res = await app.inject({
        method,
        url: path,
        ...req,
        headers: { ...req.headers, "x-test-cert": "authorized" },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 30_000);

  it.each(rejectedCertificates)(
    "rejects a signed request with client certificate $cert ($reason)",
    async ({ cert, reason }) => {
      const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
      try {
        const req = await ask(mtlsPeer, "peer-mtls");
        const res = await app.inject({
          method,
          url: path,
          ...req,
          headers: cert === undefined ? req.headers : { ...req.headers, "x-test-cert": cert },
        });
        expect(res.statusCode).toBe(403);
        expect(res.headers["federation-reason"]).toBe(reason);
      } finally {
        await app.close();
      }
    },
    30_000,
  );

  it("leaves a non-mTLS peer unaffected: a valid signature alone passes", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const req = await ask(plainPeer, "peer-plain");
      const res = await app.inject({ method, url: path, ...req });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("keeps RFC 9421 signing FIRST: a valid cert but a bad signature is still 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      // Sign for the bare path but request a different query → signature mismatch.
      const req = await ask(mtlsPeer, "peer-mtls");
      const res = await app.inject({
        method,
        url: `${path}?limit=5`,
        ...req,
        headers: { ...req.headers, "x-test-cert": "authorized" },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).not.toMatch(/^mtls-/);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("POST /peer/subscriptions — the mTLS gate is threaded uniformly (proxy-aware resolver)", () => {
  it("accepts a validly-signed mtlsRequired peer presenting an authorized, pinned cert", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const req = await signed(mtlsPeer, "POST", "/peer/subscriptions", {
        deliveryMode: "pull",
        filter: { classes: ["situation"], kinds: ["closure", "incident"] },
      });
      const res = await app.inject({
        method: "POST",
        url: "/peer/subscriptions",
        headers: { ...req.headers, "x-test-cert": "authorized" },
        payload: req.payload,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().filter).toEqual({ classes: ["situation"], kinds: ["closure", "incident"] });
    } finally {
      await app.close();
    }
  }, 30_000);

  it.each(rejectedCertificates)(
    "rejects a signed request with client certificate $cert ($reason)",
    async ({ cert, reason }) => {
      const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
      try {
        const req = await signed(mtlsPeer, "POST", "/peer/subscriptions", { deliveryMode: "pull" });
        const res = await app.inject({
          method: "POST",
          url: "/peer/subscriptions",
          ...req,
          headers: cert === undefined ? req.headers : { ...req.headers, "x-test-cert": cert },
        });
        expect(res.statusCode).toBe(403);
        expect(res.headers["federation-reason"]).toBe(reason);
      } finally {
        await app.close();
      }
    },
    30_000,
  );

  it("leaves a non-mTLS peer unaffected: a valid signature alone passes", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const req = await signed(plainPeer, "POST", "/peer/subscriptions", { deliveryMode: "pull" });
      const res = await app.inject({
        method: "POST",
        url: "/peer/subscriptions",
        headers: req.headers,
        payload: req.payload,
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("keeps RFC 9421 signing FIRST: a valid cert but a bad signature is still 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, mtlsContextFor });
    try {
      const req = await signed(mtlsPeer, "POST", "/peer/subscriptions", { deliveryMode: "pull" });
      const res = await app.inject({
        method: "POST",
        url: "/peer/subscriptions",
        headers: { ...req.headers, "x-test-cert": "authorized" },
        // Tampered body → the signature no longer verifies; mTLS must not rescue it.
        payload: Buffer.from(JSON.stringify({ deliveryMode: "webhook" })),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).not.toMatch(/^mtls-/);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("POST /peer/inbox — mTLS a TLS-terminating proxy verified", () => {
  const env = () => ({
    ...enabledEnv,
    OPENCONDITIONS_FEDERATION_CLIENT_CERT_HEADER: "X-Client-Cert-Sha256",
  });
  const post = async (local: string, headers: Record<string, string>) => {
    const app = await build({ sql, env: env(), logger: false });
    try {
      const page = pageOf([{ seq: 1, txid: "140", record: peerSituation("peer-mtls", local) }]);
      const req = await signed(mtlsPeer, "POST", "/peer/inbox", page);
      return await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: { ...req.headers, ...headers },
        payload: req.payload,
      });
    } finally {
      await app.close();
    }
  };

  it("accepts the pinned certificate the proxy names, however it writes it", async () => {
    const res = await post("proxy-pinned", { "x-client-cert-sha256": "aabbccdd" });
    expect(res.statusCode).toBe(200);
    expect(res.json().landed).toBe(1);
    expect(await countRows("proxy-pinned")).toBe(1);
  }, 30_000);

  it("refuses a request the proxy names no certificate for, or another one", async () => {
    expect((await post("p2", {})).headers["federation-reason"]).toBe("mtls-required");
    expect(
      (await post("p3", { "x-client-cert-sha256": "eeff" })).headers["federation-reason"],
    ).toBe("mtls-fingerprint-mismatch");
    // Sent twice, it names no certificate the proxy alone could have set.
    expect(
      (await post("p4", { "x-client-cert-sha256": "aabbccdd, eeff" })).headers["federation-reason"],
    ).toBe("mtls-required");
    // Caddy's fingerprint of a connection without a certificate is the
    // SHA-256 of empty input, which names none either, however it is written.
    expect(
      (
        await post("p7", {
          "x-client-cert-sha256":
            "E3:B0:C4:42:98:FC:1C:14:9A:FB:F4:C8:99:6F:B9:24:27:AE:41:E4:64:9B:93:4C:A4:95:99:1B:78:52:B8:55",
        })
      ).headers["federation-reason"],
    ).toBe("mtls-required");
  }, 30_000);

  it("takes the header only from the proxies named, when they are", async () => {
    const from = async (proxies: string, local: string) => {
      const app = await build({
        sql,
        env: { ...env(), OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES: proxies },
        logger: false,
      });
      try {
        const page = pageOf([{ seq: 1, txid: "141", record: peerSituation("peer-mtls", local) }]);
        const req = await signed(mtlsPeer, "POST", "/peer/inbox", page);
        // An injected request comes from 127.0.0.1.
        return await app.inject({
          method: "POST",
          url: "/peer/inbox",
          headers: { ...req.headers, "x-client-cert-sha256": "aabbccdd" },
          payload: req.payload,
        });
      } finally {
        await app.close();
      }
    };
    expect((await from("10.0.0.2, fd00::/8", "p5")).headers["federation-reason"]).toBe(
      "mtls-required",
    );
    expect((await from("127.0.0.0/8", "p6")).statusCode).toBe(200);
  }, 30_000);

  it("fails the boot for a peer that requires mutual TLS but pins no certificate", async () => {
    const peers = JSON.parse(enabledEnv["OPENCONDITIONS_FEDERATION_PEERS"]!) as Record<
      string,
      unknown
    >[];
    const unpinned = peers.map((p) =>
      p["instanceId"] === "peer-mtls" ? { ...p, mtlsFingerprints: [] } : p,
    );
    await expect(
      build({
        sql,
        env: { ...env(), OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify(unpinned) },
        logger: false,
      }),
    ).rejects.toThrow(/peer-mtls does not/);
  }, 30_000);
});

/** How many peer situations are shown under an id. */
async function countRows(local: string, source = "nl-ndw-events"): Promise<number> {
  return (await shownSituations(sql)).has(`oc:situation:${source}:${local}`) ? 1 : 0;
}
