import { SecretsKey } from "@openconditions/core/server";
import {
  generateInstanceKey,
  type InstanceKey,
  loadActiveKeys,
  type RecordOutboxEntry,
} from "@openconditions/federation";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { build } from "../server.js";
import { BASE_URL, routeActor } from "./actor-fixtures.js";
import { dedicatedDatabase, suiteResources } from "./dedicated-database.integration.js";
import {
  noteArchive,
  ownSituation,
  setOutboxAge,
  situationId,
  storeSituation,
  subscribeAll,
} from "./record-fixtures.js";
import { responseVerifier, signedGet } from "./signed-requests.js";

let sql: postgres.Sql;
const resources = suiteResources();
let tier1Peer: InstanceKey;
let tier0Peer: InstanceKey;
let stranger: InstanceKey;

const ARCHIVE_URL = "https://conditions.example.org/archive";
const NOW = "2026-07-13T12:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ACTOR_CONFIG = routeActor();

let enabledEnv: Record<string, string>;

/** Stores one of this instance's situations and backdates its journal entry. */
async function seed(local: string, msAgo: number): Promise<void> {
  await storeSituation(sql, ownSituation(local));
  await setOutboxAge(sql, situationId(local), msAgo, NOW);
}

const ids = (page: { orderedItems: RecordOutboxEntry[] }) =>
  page.orderedItems.map((e) => e.recordId);

beforeAll(async () => {
  sql = await dedicatedDatabase(resources, "backfill-route.integration.test", { max: 4 });
  await subscribeAll(sql, "sub-backfill-route");

  const now = new Date().toISOString();
  tier1Peer = await generateInstanceKey(now);
  tier0Peer = await generateInstanceKey(now);
  stranger = await generateInstanceKey(now);

  enabledEnv = {
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: ACTOR_CONFIG.instanceId,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(ACTOR_CONFIG),
    OPENCONDITIONS_FEDERATION_ARCHIVE_URL: ARCHIVE_URL,
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([
      {
        instanceId: "peer-tier1",
        actorUrl: "https://a.example.net/.well-known/openconditions/actor.json",
        trustTier: 1,
        pinnedKeys: [tier1Peer.keyId],
      },
      {
        instanceId: "peer-tier0",
        actorUrl: "https://b.example.net/.well-known/openconditions/actor.json",
        trustTier: 0,
        pinnedKeys: [tier0Peer.keyId],
      },
    ]),
  };
}, 120_000);

describe("GET /peer/backfill", () => {
  it("rejects an unsigned request with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      const res = await app.inject({ method: "GET", url: "/peer/backfill" });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBeDefined();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a tampered signature with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      const headers = await signedGet(tier1Peer, "/peer/backfill");
      // Point the signature at a different path than the one requested.
      const res = await app.inject({
        method: "GET",
        url: "/peer/backfill?limit=5",
        headers,
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects an unpinned peer with 401 (unknown-key)", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      const headers = await signedGet(stranger, "/peer/backfill");
      const res = await app.inject({ method: "GET", url: "/peer/backfill", headers });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBe("unknown-key");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("serves a Tier-1 peer a signed page within 30 days, redirecting older to the archive", async () => {
    await seed("bf-route-recent", 10 * DAY);
    await seed("bf-route-old", 45 * DAY);
    const archive = await noteArchive(
      sql,
      ARCHIVE_URL,
      new Date(Date.parse(NOW) - HOUR).toISOString(),
    );

    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      const path = "/peer/backfill?limit=500";
      const headers = await signedGet(tier1Peer, path);
      const res = await app.inject({ method: "GET", url: path, headers });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");

      const page = res.json();
      expect(ids(page)).toContain(situationId("bf-route-recent"));
      expect(ids(page)).not.toContain(situationId("bf-route-old"));
      const recent = page.orderedItems.find(
        (e: RecordOutboxEntry) => e.recordId === situationId("bf-route-recent"),
      );
      expect(recent).toMatchObject({ recordClass: "situation", operation: "create" });
      expect(recent.record.id).toBe(situationId("bf-route-recent"));
      expect(page.beyondWindow).toBe(true);
      // Signed with the page: each file's hash and size.
      expect(page.archive).toEqual(archive);

      const [key] = await loadActiveKeys(sql, SecretsKey.parse(TEST_SECRETS_KEY), NOW);
      const verifyAs = responseVerifier(key!, res);
      const sent = { method: "GET", url: `${BASE_URL}${path}`, headers };
      expect(await verifyAs(sent)).toEqual({ ok: true, keyId: key!.keyId });
      // The page is bound to the request it answers: not to another cursor's.
      const otherPath = "/peer/backfill?limit=500&after=1.1";
      const other = await signedGet(tier1Peer, otherPath);
      expect(
        await verifyAs({ method: "GET", url: `${BASE_URL}${otherPath}`, headers: other }),
      ).toEqual({ ok: false, reason: "bad-signature" });
    } finally {
      await app.close();
      await sql`DELETE FROM conditions.archive_file`;
    }
  }, 30_000);

  it("takes the tier from the pinned record: a Tier-0 peer only gets the last 24 hours", async () => {
    await seed("bf-route-t0-fresh", 2 * HOUR);
    await seed("bf-route-t0-2day", 2 * DAY);
    const archive = await noteArchive(
      sql,
      ARCHIVE_URL,
      new Date(Date.parse(NOW) - HOUR).toISOString(),
    );

    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      // A tier asked for in the query is refused, not honoured: the tier is the pin's.
      const asked = "/peer/backfill?limit=500&tier=2";
      const refused = await app.inject({
        method: "GET",
        url: asked,
        headers: await signedGet(tier0Peer, asked),
      });
      expect(refused.statusCode).toBe(400);

      const path = "/peer/backfill?limit=500";
      const headers = await signedGet(tier0Peer, path);
      const res = await app.inject({ method: "GET", url: path, headers });
      expect(res.statusCode).toBe(200);

      const page = res.json();
      expect(ids(page)).toContain(situationId("bf-route-t0-fresh"));
      expect(ids(page)).not.toContain(situationId("bf-route-t0-2day"));
      expect(page.beyondWindow).toBe(true);
      expect(page.archive).toEqual(archive);
    } finally {
      await app.close();
      await sql`DELETE FROM conditions.archive_file`;
    }
  }, 30_000);

  it("rejects malformed query parameters with 400 (after authenticating)", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => NOW });
    try {
      for (const path of ["/peer/backfill?after=abc", "/peer/backfill?after=1.1&kind=incident"]) {
        const headers = await signedGet(tier1Peer, path);
        const res = await app.inject({ method: "GET", url: path, headers });
        expect(res.statusCode, path).toBe(400);
      }
    } finally {
      await app.close();
    }
  }, 30_000);
});
