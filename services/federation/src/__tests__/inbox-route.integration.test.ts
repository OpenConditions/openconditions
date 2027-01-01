import { runMigrations, waitForSchemaVersion } from "@openconditions/core/server";
import {
  blockPeer,
  createInMemoryRateLimiter,
  ensureJournalEpoch,
  generateInstanceKey,
  getPeerHealth,
  type InstanceKey,
  type PeerRatePolicy,
  storePeerVersions,
  unblockPeer,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import {
  createTestDatabase,
  federationRoleUrl,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../server.js";
import { routeEnv } from "./actor-fixtures.js";
import { holdGrant, pageOf, peerSituation, registry, shownSituations } from "./record-fixtures.js";
import { signed } from "./signed-requests.js";

/** A deliberately tiny budget so a second record trips the limiter in-test. */
const TIGHT_POLICY: PeerRatePolicy = { inbox: 1, read: 1, walk: 1, control: 1 };

let db: TestDatabase;
let sql: postgres.Sql;
let peerA: InstanceKey;
let peerB: InstanceKey;
let peerC: InstanceKey;
let stranger: InstanceKey;

let enabledEnv: Record<string, string>;

/** Each peer is the origin of one source: a source is read from one peer at a time. */
const A_SOURCE = "nl-ndw-events";
const B_SOURCE = "nl-rws";
const idOf = (local: string) => `oc:situation:${A_SOURCE}:${local}`;
const ofB = (local: string) => peerSituation("peer-b", local, 1, B_SOURCE);

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  await runMigrations(db.url);
  sql = postgres(federationRoleUrl(db), { max: 4, onnotice: () => {} });
  await waitForSchemaVersion(sql, { timeoutMs: 1000 });

  const now = new Date().toISOString();
  peerA = await generateInstanceKey(now);
  peerB = await generateInstanceKey(now);
  peerC = await generateInstanceKey(now);
  stranger = await generateInstanceKey(now);
  // Peers A and B have had their actor documents verified; peer C has not.
  await storePeerVersions(sql, "peer-a", schemaVersions(registry), now);
  await storePeerVersions(sql, "peer-b", schemaVersions(registry), now);

  enabledEnv = routeEnv(peerA, peerB, {
    instanceId: "peer-c",
    actorUrl: "https://c.example.net/.well-known/openconditions/actor.json",
    trustTier: 1,
    pinnedKeys: [peerC.keyId],
  });
});

afterAll(async () => {
  await sql?.end();
  await db?.close();
}, 30_000);

it("starts a journal epoch as the service's own role", async () => {
  await db.sql`DELETE FROM conditions.federation_journal`;
  expect((await ensureJournalEpoch(sql, { now: new Date().toISOString() })).started).toBe(true);
});

describe("POST /peer/inbox — the trust boundary", () => {
  beforeAll(async () => {
    // A new journal epoch invalidates every grant from the previous history.
    await holdGrant(db.sql, "peer-a", A_SOURCE);
    await holdGrant(db.sql, "peer-b", B_SOURCE);
  });

  it("rejects an unsigned page with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify(pageOf([])),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBeDefined();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a tampered page (bad signature) with 401 — the WHOLE page", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const page = pageOf([{ seq: 1, txid: "100", record: peerSituation("peer-a", "t1") }]);
      const req = await signed(peerA, "POST", "/peer/inbox", page);
      const res = await app.inject({
        method: "POST",
        url: "/peer/inbox",
        headers: req.headers,
        payload: Buffer.from(JSON.stringify({ ...page, tampered: true })),
      });
      expect(res.statusCode).toBe(401);
      expect(await countRows(idOf("t1"))).toBe(0);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects an unpinned peer with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const page = pageOf([{ seq: 1, txid: "100", record: peerSituation("peer-a", "t2") }]);
      const req = await signed(stranger, "POST", "/peer/inbox", page);
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBe("unknown-key");
      expect(await countRows(idOf("t2"))).toBe(0);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("answers 503 Retry-After to a peer whose capabilities are not yet known", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const page = pageOf([{ seq: 1, txid: "150", record: peerSituation("peer-c", "cap-1") }]);
      const req = await signed(peerC, "POST", "/peer/inbox", page);
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(res.statusCode).toBe(503);
      expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
      expect(res.headers["federation-reason"]).toBe("capabilities-unknown");
      expect(await countRows(idOf("cap-1"))).toBe(0);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("lands a valid signed page from a pinned peer under the grant held of it", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const page = pageOf([
        { seq: 7, txid: "200", record: peerSituation("peer-a", "in-1") },
        { seq: 9, txid: "201", record: peerSituation("peer-a", "in-2") },
      ]);
      const req = await signed(peerA, "POST", "/peer/inbox", page);
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ landed: 2, unused: 0, skipped: [] });
      expect((await shownSituations(sql)).get(idOf("in-1"))).toBe("peer-a");
      // Never among this instance's own records.
      expect(await sql`SELECT id FROM conditions.situation`).toEqual([]);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("applies a later erasure while data in the same push waits for disposal", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    const send = async (page: Record<string, unknown>) => {
      const request = await signed(peerA, "POST", "/peer/inbox", page);
      return app.inject({ method: "POST", url: "/peer/inbox", ...request });
    };
    try {
      const initial = pageOf([{ seq: 1, txid: "220", record: peerSituation("peer-a", "gone") }]);
      expect((await send(initial)).statusCode).toBe(200);
      const [old] = initial["orderedItems"] as { sourceEpoch: string; position: number }[];
      if (!old) throw new Error("expected a known position");
      // Two pending turns survive a service restart. One landing cannot
      // drain them both, even if neither has any matching bodies left.
      await sql`INSERT INTO conditions.peer_erasure (origin,revision,digests)
        VALUES ('peer-a',-2,ARRAY[repeat('0',64)]), ('peer-a',-1,ARRAY[repeat('1',64)])`;
      const page = pageOf([{ seq: 2, txid: "221", record: peerSituation("peer-a", "retry") }]);
      (page["orderedItems"] as unknown[]).push({
        sourceId: A_SOURCE,
        sourceEpoch: old.sourceEpoch,
        position: old.position,
        version: 3,
        operation: "erase",
        recordClass: "situation",
      });
      const before = await getPeerHealth(sql, "peer-a");
      const deferred = await send(page);
      expect(deferred.statusCode).toBe(503);
      expect(deferred.headers["retry-after"]).toBe("1");
      expect((await shownSituations(sql)).has(idOf("gone"))).toBe(false);
      expect(await countRows(idOf("retry"))).toBe(0);
      expect(await getPeerHealth(sql, "peer-a")).toEqual(before);
      expect((await send(page)).statusCode).toBe(200);
      expect(await countRows(idOf("gone"))).toBe(0);
      expect(await countRows(idOf("retry"))).toBe(1);
      expect(await sql`SELECT 1 FROM conditions.peer_erasure`).toEqual([]);
    } finally {
      await db.sql`DELETE FROM conditions.peer_erasure WHERE origin='peer-a' AND revision < 0`;
      await app.close();
    }
  }, 30_000);

  it("acknowledges a cancellation only once it is applied, even while an erasure is still to be read", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    const send = async (page: Record<string, unknown>) => {
      const request = await signed(peerA, "POST", "/peer/inbox", page);
      return app.inject({ method: "POST", url: "/peer/inbox", ...request });
    };
    const barrier = (pending: boolean) => sql`
      UPDATE conditions.peer_grant
         SET controls_pending = ${pending}, control_revision = control_revision + 1
       WHERE origin = 'peer-a'`;
    try {
      const closed = pageOf([{ seq: 1, txid: "230", record: peerSituation("peer-a", "ended") }]);
      expect((await send(closed)).json()).toMatchObject({ landed: 1 });
      const [entry] = closed["orderedItems"] as Record<string, unknown>[];
      const { record: _record, ...place } = entry!;
      await barrier(true);
      const ended = await send({
        ...closed,
        orderedItems: [{ ...place, version: 2, operation: "delete", reason: "cancelled" }],
      });
      expect(ended.statusCode).toBe(200);
      expect(ended.json()).toEqual({ landed: 1, unused: 0, skipped: [] });
      expect(await countRows(idOf("ended"))).toBe(0);
      const news = pageOf([{ seq: 3, txid: "231", record: peerSituation("peer-a", "news") }]);
      expect((await send(news)).json()).toEqual({ landed: 0, unused: 1, skipped: [] });
      await barrier(false);
      expect((await send(closed)).json()).toEqual({ landed: 0, unused: 1, skipped: [] });
      expect(await countRows(idOf("ended"))).toBe(0);
      expect((await send(news)).json()).toMatchObject({ landed: 1 });
    } finally {
      await barrier(false);
      await app.close();
    }
  }, 30_000);

  it.each(["40001", "23502", "22P02"])(
    "retries a partially committed page after local SQL %s without penalizing the peer",
    async (code) => {
      const firstLocal = `retry-first-${code}`;
      const secondLocal = `retry-second-${code}`;
      const app = await build({ sql, env: enabledEnv, logger: false });
      await db.sql`CREATE FUNCTION conditions.fail_inbox_retry_test() RETURNS trigger AS $$
      BEGIN
        IF NEW.record_id LIKE 'oc:situation:nl-ndw-events:retry-second-%' THEN
          RAISE EXCEPTION 'temporary local failure' USING ERRCODE = TG_ARGV[0];
        END IF;
        RETURN NEW;
      END;
    $$ LANGUAGE plpgsql`;
      await db.sql.unsafe(`CREATE TRIGGER fail_inbox_retry_test BEFORE INSERT ON conditions.peer_record
      FOR EACH ROW EXECUTE FUNCTION conditions.fail_inbox_retry_test('${code}')`);
      try {
        const page = pageOf([
          { seq: 1, txid: "290", record: peerSituation("peer-a", firstLocal) },
          { seq: 2, txid: "290", record: peerSituation("peer-a", secondLocal) },
        ]);
        const before = await getPeerHealth(sql, "peer-a");
        const first = await signed(peerA, "POST", "/peer/inbox", page);
        const failed = await app.inject({ method: "POST", url: "/peer/inbox", ...first });
        expect(failed.statusCode).toBe(500);
        expect(await getPeerHealth(sql, "peer-a")).toEqual(before);
        expect(await countRows(idOf(firstLocal))).toBe(1);
        expect(await countRows(idOf(secondLocal))).toBe(0);

        await db.sql`DROP TRIGGER fail_inbox_retry_test ON conditions.peer_record`;
        const retry = await signed(peerA, "POST", "/peer/inbox", page);
        const succeeded = await app.inject({ method: "POST", url: "/peer/inbox", ...retry });
        expect(succeeded.statusCode).toBe(200);
        // The record that landed before the failure is held already.
        expect(succeeded.json()).toEqual({ landed: 1, unused: 1, skipped: [] });
        expect(await countRows(idOf(firstLocal))).toBe(1);
        expect(await countRows(idOf(secondLocal))).toBe(1);
        expect(await getPeerHealth(sql, "peer-a")).toEqual(before);
      } finally {
        await db.sql`DROP TRIGGER IF EXISTS fail_inbox_retry_test ON conditions.peer_record`;
        await db.sql`DROP FUNCTION conditions.fail_inbox_retry_test()`;
        await app.close();
      }
    },
    30_000,
  );

  it("skips and reports what it may not keep, counting each against the peer's schema health", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const before = (await getPeerHealth(sql, "peer-a"))?.schemaFailures ?? 0;
      const page = pageOf([
        // Peer B's record, delivered by peer A: a relay, refused.
        { seq: 1, txid: "300", record: peerSituation("peer-b", "relay") },
        { seq: 2, txid: "300", record: peerSituation("peer-a", "own") },
      ]);
      (page["orderedItems"] as unknown[]).push({ seq: 3, txid: "300", operation: "update" });
      const req = await signed(peerA, "POST", "/peer/inbox", page);
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.landed).toBe(1);
      expect(body.skipped).toEqual([
        { recordId: idOf("relay"), reason: expect.stringMatching(/peer-b's/) },
        { reason: "malformed entry" },
      ]);
      expect(await countRows(idOf("relay"))).toBe(0);
      expect((await getPeerHealth(sql, "peer-a"))!.schemaFailures).toBe(before + 2);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("lands nothing of a source read from another peer, or from this instance", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const first = pageOf([{ seq: 1, txid: "400", record: peerSituation("peer-a", "shared") }]);
      const reqA = await signed(peerA, "POST", "/peer/inbox", first);
      await app.inject({ method: "POST", url: "/peer/inbox", ...reqA });

      const second = pageOf([{ seq: 1, txid: "50", record: peerSituation("peer-b", "shared", 4) }]);
      const reqB = await signed(peerB, "POST", "/peer/inbox", second);
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...reqB });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ landed: 0, unused: 1, skipped: [] });
      expect((await shownSituations(sql)).get(idOf("shared"))).toBe("peer-a");

      const own = peerSituation("peer-a", "of-ours", 1, "de-autobahn-events");
      const reqOwn = await signed(
        peerA,
        "POST",
        "/peer/inbox",
        pageOf([{ seq: 1, txid: "51", record: own }]),
      );
      const ours = await app.inject({ method: "POST", url: "/peer/inbox", ...reqOwn });
      expect(ours.json()).toEqual({ landed: 0, unused: 1, skipped: [] });
    } finally {
      await app.close();
    }
  }, 30_000);

  it("answers 400 on a body without orderedItems", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const req = await signed(peerA, "POST", "/peer/inbox", { not: "a page" });
      const res = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rate-limits a peer that exceeds its per-minute record budget with 429", async () => {
    const app = await build({
      sql,
      env: enabledEnv,
      logger: false,
      rateLimiter: createInMemoryRateLimiter({ policyForTier: () => TIGHT_POLICY }),
    });
    try {
      const first = pageOf([{ seq: 1, txid: "500", record: peerSituation("peer-a", "rl-1") }]);
      const req1 = await signed(peerA, "POST", "/peer/inbox", first);
      const res1 = await app.inject({ method: "POST", url: "/peer/inbox", ...req1 });
      expect(res1.statusCode).toBe(200);

      const second = pageOf([{ seq: 2, txid: "501", record: peerSituation("peer-a", "rl-2") }]);
      const req2 = await signed(peerA, "POST", "/peer/inbox", second);
      const res2 = await app.inject({ method: "POST", url: "/peer/inbox", ...req2 });
      expect(res2.statusCode).toBe(429);
      expect(res2.headers["retry-after"]).toBeDefined();
      expect(res2.headers["federation-reason"]).toBe("rate-limited");
      expect(await countRows(idOf("rl-2"))).toBe(0);

      // The cap is per PEER: peer B is unaffected by peer A's exhaustion.
      const third = pageOf([{ seq: 1, txid: "502", record: ofB("rl-3") }]);
      const req3 = await signed(peerB, "POST", "/peer/inbox", third);
      const res3 = await app.inject({ method: "POST", url: "/peer/inbox", ...req3 });
      expect(res3.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("resumes transport after unblocking without restoring the previous grant", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      await blockPeer(sql, {
        peerId: "peer-a",
        reason: "operator decision",
        createdBy: "op-test",
        now: new Date().toISOString(),
      });

      const page = pageOf([{ seq: 1, txid: "600", record: peerSituation("peer-a", "blk-1") }]);
      const req = await signed(peerA, "POST", "/peer/inbox", page);
      const blocked = await app.inject({ method: "POST", url: "/peer/inbox", ...req });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().reason).toBe("blocked");
      // The block stops the request BEFORE ingest — nothing landed.
      expect(await countRows(idOf("blk-1"))).toBe(0);

      // The block is LOCAL only — it is never written into the peers document
      // this instance publishes (no auto-sync / propagation).
      const peersDoc = await app.inject({
        method: "GET",
        url: "/.well-known/openconditions/peers.json",
      });
      expect(peersDoc.statusCode).toBe(200);
      expect(peersDoc.json().peers).toContainEqual(
        expect.objectContaining({ instanceId: "peer-a" }),
      );
      expect(peersDoc.body).not.toContain("operator decision");

      await unblockPeer(sql, "peer-a");
      const page2 = pageOf([{ seq: 2, txid: "601", record: peerSituation("peer-a", "blk-2") }]);
      const req2 = await signed(peerA, "POST", "/peer/inbox", page2);
      const restored = await app.inject({ method: "POST", url: "/peer/inbox", ...req2 });
      expect(restored.statusCode).toBe(200);
      expect(restored.json()).toEqual({ landed: 0, unused: 1, skipped: [] });
      expect(await countRows(idOf("blk-2"))).toBe(0);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("records rate and replay failures against peer HEALTH (never record truth)", async () => {
    const app = await build({
      sql,
      env: enabledEnv,
      logger: false,
      rateLimiter: createInMemoryRateLimiter({ policyForTier: () => TIGHT_POLICY }),
    });
    try {
      const before = await getPeerHealth(sql, "peer-b");
      const rateBefore = before?.rateViolations ?? 0;
      const replayBefore = before?.replayFailures ?? 0;

      // A first valid page lands and consumes the tight budget's single slot.
      const first = pageOf([{ seq: 1, txid: "700", record: ofB("h-1") }]);
      const r1 = await signed(peerB, "POST", "/peer/inbox", first);
      const ok = await app.inject({ method: "POST", url: "/peer/inbox", ...r1 });
      expect(ok.statusCode).toBe(200);

      // A second (freshly-signed) page authenticates but trips the limiter → 429
      // and a rate violation counted against health. The record that DID land
      // is untouched — a transport refusal never unwinds truth.
      const second = pageOf([{ seq: 2, txid: "701", record: ofB("h-2") }]);
      const r2 = await signed(peerB, "POST", "/peer/inbox", second);
      const over = await app.inject({ method: "POST", url: "/peer/inbox", ...r2 });
      expect(over.statusCode).toBe(429);
      expect(await countRows(ofB("h-1")["id"] as string)).toBe(1);

      // Replaying the first request (same signed nonce) fails on the verify path
      // under peer-b's pinned key → a replay failure counted against health.
      const replay = await app.inject({ method: "POST", url: "/peer/inbox", ...r1 });
      expect(replay.statusCode).toBe(401);
      expect(replay.headers["federation-reason"]).toBe("replayed");

      const after = await getPeerHealth(sql, "peer-b");
      expect(after!.rateViolations).toBeGreaterThan(rateBefore);
      expect(after!.replayFailures).toBeGreaterThan(replayBefore);
    } finally {
      await app.close();
    }
  }, 30_000);
});

/** How many peer situations are shown under an id. */
const countRows = async (id: string) => ((await shownSituations(sql)).has(id) ? 1 : 0);
