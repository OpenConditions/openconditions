import { runMigrations, waitForSchemaVersion } from "@openconditions/core/server";
import {
  blockPeer,
  createInMemoryRateLimiter,
  ensureJournalEpoch,
  generateInstanceKey,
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

let lines: string[] = [];
/** Whom the log of the service names as refused, and why. */
const refusals = () =>
  lines
    .map((line) => JSON.parse(line) as { msg: string; peer?: string; reason?: string })
    .filter(({ msg }) => msg === "refused a request")
    .map(({ peer, reason }) => ({ peer, reason }));

type App = Awaited<ReturnType<typeof build>>;
async function serving(
  use: (app: App) => Promise<void>,
  options: Partial<Parameters<typeof build>[0]> = {},
) {
  lines = [];
  const logger = { level: "warn", stream: { write: (line: string) => void lines.push(line) } };
  const app = await build({ sql, env, logger, ...options });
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

    const message = await signed(peerA, "POST", url, ask("peer-a"));
    const altered = await app.inject({
      method: "POST",
      url,
      headers: message.headers,
      payload: Buffer.from(JSON.stringify(ask("peer-b"))),
    });
    expect(altered.statusCode).toBe(401);
    expect(altered.headers["federation-reason"]).toBe("bad-digest");
    // Found before any key is looked up, so the log names nobody.
    expect(refusals()).toEqual([]);

    const other = await signed(peerA, "POST", url, ask("peer-a"));
    const forged = await app.inject({
      method: "POST",
      url,
      headers: { ...message.headers, Signature: other.headers["Signature"]! },
      payload: message.payload,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.headers["federation-reason"]).toBe("bad-signature");
    expect(refusals()).toEqual([{ peer: "peer-a", reason: "bad-signature" }]);

    const foreign = await signed(stranger, "POST", url, ask("peer-a"));
    const unknown = await app.inject({ method: "POST", url, ...foreign });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.headers["federation-reason"]).toBe("unknown-key");
    expect(refusals()).toHaveLength(1);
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

it("says in the log whose request went over the budget and whose was replayed", async () => {
  await serving(
    async (app) => {
      const first = await signed(peerB, "POST", url, ask("peer-b"));
      expect((await app.inject({ method: "POST", url, ...first })).statusCode).toBe(200);
      const second = await signed(peerB, "POST", url, ask("peer-b"));
      expect((await app.inject({ method: "POST", url, ...second })).statusCode).toBe(429);
      const replay = await app.inject({ method: "POST", url, ...first });
      expect(replay.statusCode).toBe(401);
      expect(replay.headers["federation-reason"]).toBe("replayed");
      expect(refusals()).toEqual([
        { peer: "peer-b", reason: "rate-limited" },
        { peer: "peer-b", reason: "replayed" },
      ]);
    },
    {
      rateLimiter: createInMemoryRateLimiter({
        policyForTier: () => ({ read: 1, walk: 1, control: 1 }),
      }),
    },
  );
}, 30_000);

it("holds a signature to the clock the service goes by", async () => {
  const later = new Date(Date.now() + 3_600_000).toISOString();
  await serving(
    async (app) => {
      const post = async (at?: string) =>
        app.inject({
          method: "POST",
          url,
          ...(await signed(peerA, "POST", url, ask("peer-a"), undefined, at)),
        });
      expect((await post(later)).statusCode).toBe(200);
      const expired = await post();
      expect(expired.statusCode).toBe(401);
      expect(expired.json().reason).toBe("expired");
    },
    { now: () => later },
  );
});
