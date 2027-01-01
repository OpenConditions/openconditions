import { runMigrations, waitForSchemaVersion } from "@openconditions/core/server";
import {
  blockPeer,
  createInMemoryRateLimiter,
  ensureJournalEpoch,
  generateInstanceKey,
  getPeerHealth,
  type InstanceKey,
  unblockPeer,
} from "@openconditions/federation";
import {
  createTestDatabase,
  federationRoleUrl,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { build } from "../server.js";
import { routeActor, routeEnv } from "./actor-fixtures.js";
import { signed } from "./signed-requests.js";

/** What every signed route holds a peer to, over the service's own database role. */
let db: TestDatabase;
let sql: postgres.Sql;
let peerA: InstanceKey;
let peerB: InstanceKey;
let stranger: InstanceKey;
let env: Record<string, string>;

const url = "/peer/products";
const ask = (audience: string) => ({
  type: "ProductsRequest",
  protocol: "0.4",
  origin: routeActor().instanceId,
  audience,
});

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  await runMigrations(db.url);
  sql = postgres(federationRoleUrl(db), { max: 4, onnotice: () => {} });
  await waitForSchemaVersion(sql, { timeoutMs: 1000 });
  const now = new Date().toISOString();
  [peerA, peerB, stranger] = await Promise.all([
    generateInstanceKey(now),
    generateInstanceKey(now),
    generateInstanceKey(now),
  ]);
  env = routeEnv(peerA, peerB);
});

afterAll(async () => {
  await sql?.end();
  await db?.close();
}, 30_000);

type App = Awaited<ReturnType<typeof build>>;
async function serving(
  use: (app: App) => Promise<void>,
  options: Partial<Parameters<typeof build>[0]> = {},
) {
  const app = await build({ sql, env, logger: false, ...options });
  try {
    await use(app);
  } finally {
    await app.close();
  }
}

it("starts a journal epoch as the service's own role", async () => {
  await db.sql`DELETE FROM conditions.federation_journal`;
  expect((await ensureJournalEpoch(sql, { now: new Date().toISOString() })).started).toBe(true);
});

it("answers a message that is unsigned, altered or of an unknown key with 401", async () => {
  await serving(async (app) => {
    const unsigned = await app.inject({ method: "POST", url, payload: ask("peer-a") });
    expect(unsigned.statusCode).toBe(401);
    expect(unsigned.headers["federation-reason"]).toBeDefined();

    const failures = async () => (await getPeerHealth(sql, "peer-a"))?.signatureFailures ?? 0;
    const before = await failures();
    const message = await signed(peerA, "POST", url, ask("peer-a"));
    const altered = await app.inject({
      method: "POST",
      url,
      headers: message.headers,
      payload: Buffer.from(JSON.stringify(ask("peer-b"))),
    });
    expect(altered.statusCode).toBe(401);
    expect(altered.headers["federation-reason"]).toBe("bad-digest");
    // Found before any key is looked up, so it is counted against nobody.
    expect(await failures()).toBe(before);

    const other = await signed(peerA, "POST", url, ask("peer-a"));
    const forged = await app.inject({
      method: "POST",
      url,
      headers: { ...message.headers, Signature: other.headers["Signature"]! },
      payload: message.payload,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.headers["federation-reason"]).toBe("bad-signature");
    // Counted against the peer whose key it names, and for its transport alone.
    expect(await failures()).toBe(before + 1);

    const foreign = await signed(stranger, "POST", url, ask("peer-a"));
    const unknown = await app.inject({ method: "POST", url, ...foreign });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.headers["federation-reason"]).toBe("unknown-key");
  });
}, 30_000);

it("refuses a blocked peer, tells nobody of the block, and answers it again once it is lifted", async () => {
  await serving(async (app) => {
    await blockPeer(sql, {
      peerId: "peer-a",
      reason: "operator decision",
      createdBy: "op-test",
      now: new Date().toISOString(),
    });
    const post = async () =>
      app.inject({ method: "POST", url, ...(await signed(peerA, "POST", url, ask("peer-a"))) });
    const blocked = await post();
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().reason).toBe("blocked");
    const peers = await app.inject({
      method: "GET",
      url: "/.well-known/openconditions/peers.json",
    });
    expect(peers.json().peers).toContainEqual(expect.objectContaining({ instanceId: "peer-a" }));
    expect(peers.body).not.toContain("operator decision");

    await unblockPeer(sql, "peer-a");
    expect((await post()).statusCode).toBe(200);
  });
}, 30_000);

it("counts what goes over the budget and what is replayed against a peer's health", async () => {
  await serving(
    async (app) => {
      const before = await getPeerHealth(sql, "peer-b");
      const first = await signed(peerB, "POST", url, ask("peer-b"));
      expect((await app.inject({ method: "POST", url, ...first })).statusCode).toBe(200);
      const second = await signed(peerB, "POST", url, ask("peer-b"));
      expect((await app.inject({ method: "POST", url, ...second })).statusCode).toBe(429);
      const replay = await app.inject({ method: "POST", url, ...first });
      expect(replay.statusCode).toBe(401);
      expect(replay.headers["federation-reason"]).toBe("replayed");
      const after = await getPeerHealth(sql, "peer-b");
      expect(after!.rateViolations).toBe((before?.rateViolations ?? 0) + 1);
      expect(after!.replayFailures).toBe((before?.replayFailures ?? 0) + 1);
    },
    {
      rateLimiter: createInMemoryRateLimiter({
        policyForTier: () => ({ read: 1, walk: 1, control: 1 }),
      }),
    },
  );
}, 30_000);
