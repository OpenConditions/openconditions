import {
  expireSubscriptions,
  generateInstanceKey,
  type InstanceKey,
  type OutboxEntry,
  SUBSCRIPTION_LEASE_SEC,
} from "@openconditions/federation";
import type postgres from "postgres";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { build } from "../server.js";
import { routeEnv } from "./actor-fixtures.js";
import { dedicatedDatabase, suiteResources } from "./dedicated-database.integration.js";
import { syncNdwSource } from "./ndw-fixtures.js";
import {
  type OwnSituationOptions,
  ownSituation,
  publishThenCancel,
  setOutboxAge,
  situationId,
  storeSituation,
} from "./record-fixtures.js";
import { signed } from "./signed-requests.js";

let sql: postgres.Sql;
const resources = suiteResources();
let peerA: InstanceKey;
let peerB: InstanceKey;
let peer0: InstanceKey;
let stranger: InstanceKey;

let enabledEnv: Record<string, string>;

beforeAll(async () => {
  sql = await dedicatedDatabase(resources, "subscription-route.integration.test", { max: 4 });
  await syncNdwSource(sql);

  const now = new Date().toISOString();
  peerA = await generateInstanceKey(now);
  peerB = await generateInstanceKey(now);
  peer0 = await generateInstanceKey(now);
  stranger = await generateInstanceKey(now);

  enabledEnv = routeEnv(peerA, peerB, {
    instanceId: "peer-tier0",
    actorUrl: "https://c.example.net/.well-known/openconditions/actor.json",
    trustTier: 0,
    pinnedKeys: [peer0.keyId],
  });
}, 120_000);

describe("POST /peer/subscriptions — authentication", () => {
  it("rejects an unsigned request with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/peer/subscriptions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ deliveryMode: "pull" }),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBeDefined();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a tampered body (bad signature) with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const req = await signed(peerA, "POST", "/peer/subscriptions", { deliveryMode: "pull" });
      const res = await app.inject({
        method: "POST",
        url: "/peer/subscriptions",
        headers: req.headers,
        payload: Buffer.from(JSON.stringify({ deliveryMode: "webhook" })), // different bytes
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects an unknown (unpinned) peer with 401", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, stranger, { deliveryMode: "pull" });
      expect(res.statusCode).toBe(401);
      expect(res.headers["federation-reason"]).toBe("unknown-key");
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("subscription CRUD and ownership", () => {
  beforeEach(async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
  });

  it("creates a subscription and returns its id", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "pull",
        filter: { bbox: [4, 50, 6, 54] },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.id).toBeDefined();
      expect(body.peerId).toBe("peer-a");
      expect(body.cursor).toBe("0.0");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("stores a record filter naming classes, kinds and domains", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const filter = {
        classes: ["situation", "feature"],
        kinds: ["closure", "incident"],
        domains: ["roads"],
        minEvidenceTier: "self_reported",
      };
      const id = await createSub(app, peerA, { deliveryMode: "pull", filter });
      const res = await request(app, "GET", `/peer/subscriptions/${id}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().filter).toEqual(filter);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("a peer lists only its OWN subscriptions", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      await createSub(app, peerA, { deliveryMode: "pull" });
      const id = await createSub(app, peerB, { deliveryMode: "pull" });

      const res = await request(app, "GET", "/peer/subscriptions", { key: peerB });
      expect(res.statusCode).toBe(200);
      const { subscriptions } = res.json();
      expect(subscriptions).toEqual([expect.objectContaining({ id, peerId: "peer-b" })]);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("returns 403 on a cross-peer GET and DELETE", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const id = await createSub(app, peerA, { deliveryMode: "pull" });
      const path = `/peer/subscriptions/${id}`;

      for (const method of ["GET", "DELETE"] as const) {
        const res = await request(app, method, path, { key: peerB });
        expect(res.statusCode, method).toBe(403);
      }

      // The owner can GET, PATCH and DELETE.
      expect((await request(app, "GET", path)).statusCode).toBe(200);
      const resPatch = await request(app, "PATCH", path, {
        body: {
          filter: { bbox: [1, 1, 2, 2] },
        },
      });
      expect(resPatch.statusCode).toBe(200);
      expect(resPatch.json().filter.bbox).toEqual([1, 1, 2, 2]);
      expect((await request(app, "DELETE", path)).statusCode).toBe(204);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("subscription validation (422)", () => {
  it("rejects an over-broad webhook filter", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "webhook",
        inboxUrl: "https://peer-a.example.net/inbox",
        filter: {},
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("over-broad-filter");
      expect(res.json().recommended).toEqual({ kinds: ["closure", "incident"] });
    } finally {
      await app.close();
    }
  }, 30_000);

  it("treats a filter naming only classes as over-broad, recommending kinds on top of it", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "sse",
        filter: { classes: ["situation"] },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("over-broad-filter");
      expect(res.json().recommended).toEqual({
        classes: ["situation"],
        kinds: ["closure", "incident"],
      });
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a subscription wanting readings, which have no events", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "pull",
        filter: { classes: ["observation"], bbox: [4, 50, 6, 54] },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("invalid-filter");
      expect(res.json().error).toMatch(/classes that have events.*not observation/);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a filter naming an unknown record class", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "pull",
        filter: { classes: ["event"] },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("invalid-filter");
      expect(res.json().error).toMatch(/event/);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a webhook without an inboxUrl", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "webhook",
        filter: { bbox: [4, 50, 6, 54] },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("inbox-required");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects a webhook with a private/loopback inboxUrl (SSRF)", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "webhook",
        inboxUrl: "https://127.0.0.1/inbox",
        filter: { bbox: [4, 50, 6, 54] },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("inbox-not-public");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("takes a private inbox only on the peer's own allowed host", async () => {
    const app = await build({
      sql,
      env: { ...enabledEnv, OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: "a.example.net,b.example.net" },
      logger: false,
    });
    const subscribe = (inboxUrl: string) =>
      post(app, peerA, {
        deliveryMode: "webhook",
        inboxUrl,
        filter: { bbox: [4, 50, 6, 54] },
      });
    try {
      const own = await subscribe("http://a.example.net:4300/peer/inbox");
      expect(own.statusCode).toBe(201);
      await sql`DELETE FROM conditions.federation_subscription WHERE id = ${own.json().id}`;
      const other = await subscribe("https://b.example.net/peer/inbox");
      expect(other.statusCode).toBe(422);
      expect(other.json().code).toBe("inbox-not-public");
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("GET /peer/stream — authenticated SSE THROUGH the subscription model", () => {
  it("requires a subscriptionId and rejects a cross-peer/unknown one", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const noId = await signed(peerA, "GET", "/peer/stream");
      expect(
        (await app.inject({ method: "GET", url: "/peer/stream", headers: noId.headers }))
          .statusCode,
      ).toBe(400);

      // A subscription owned by peer B cannot be streamed by peer A.
      const bId = await createSub(app, peerB, {
        deliveryMode: "sse",
        filter: { bbox: [4, 50, 6, 54] },
      });
      const crossPath = `/peer/stream?subscriptionId=${bId}`;
      const cross = await signed(peerA, "GET", crossPath);
      expect(
        (await app.inject({ method: "GET", url: crossPath, headers: cross.headers })).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("rejects an over-broad SSE subscription at creation (no firehose over a push channel)", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const res = await post(app, peerA, {
        deliveryMode: "sse",
        filter: {},
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe("over-broad-filter");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("streams a subscription's records (snapshot + live) as `record` frames carrying the composite cursor", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const id = await createSub(app, peerA, {
        deliveryMode: "sse",
        priorityOnly: false,
        filter: { bbox: [18, 51, 19, 53] },
      });
      const path = `/peer/stream?subscriptionId=${id}`;

      await insertSituation("sse-snap", { lon: 18.5 });

      const req = await signed(peerA, "GET", path);
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: req.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");

      const reader = res.body!.getReader();
      const events = await readEvents(reader, 1, 8000, (e) => e.data.includes("sse-snap"));
      expect(events.length).toBeGreaterThan(0);
      const snap = events[0]!;
      expect(snap.event).toBe("record");
      const { cursor, entry } = JSON.parse(snap.data) as {
        cursor: string;
        entry: OutboxEntry;
      };
      expect(cursor).toMatch(/^\d+\.\d+$/);
      expect(snap.id).toBe(cursor);
      expect(entry).toMatchObject({
        operation: "create",
        recordClass: "situation",
        recordId: situationId("sse-snap"),
        kind: "incident",
      });
      expect(entry.record?.id).toBe(situationId("sse-snap"));

      await insertSituation("sse-live", { lon: 18.6 });
      const live = await readEvents(reader, 1, 8000, (e) => e.data.includes("sse-live"));
      expect(live.length).toBeGreaterThan(0);
      expect(live[live.length - 1]!.event).toBe("record");
      expect(JSON.parse(live[live.length - 1]!.data).cursor as string).toMatch(/^\d+\.\d+$/);

      await reader.cancel();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("respects the subscription's priorityOnly — a non-priority matching record is NOT streamed", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const id = await createSub(app, peerA, {
        deliveryMode: "sse",
        priorityOnly: true,
        filter: {
          bbox: [20, 51, 21, 53],
          kinds: ["roadworks"],
        },
      });
      const path = `/peer/stream?subscriptionId=${id}`;

      // Both match the filter; only works that close the carriageway are a priority entry.
      await insertSituation("sse-works", { lon: 20.4, kind: "roadworks" });
      await insertSituation("sse-closure", { lon: 20.5, kind: "roadworks", closure: true });

      const req = await signed(peerA, "GET", path);
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: req.headers });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      try {
        const events = await readEvents(reader, 2, 8000, (e) => e.event === "record");
        expect(records(events)).toEqual([situationId("sse-closure")]);
      } finally {
        await reader.cancel();
      }
    } finally {
      await app.close();
    }
  }, 30_000);

  it("floors a Tier-0 peer's SSE snapshot to 24h: an entry older than the window is NOT replayed from cursor 0.0", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      // peer-tier0 (pinned Tier-0). Its subscription defaults to cursor 0.0.
      const id = await createSub(app, peer0, {
        deliveryMode: "sse",
        priorityOnly: false,
        filter: { bbox: [29, 51, 31, 53] },
      });
      await insertSituation("sse-t0-old", { lon: 30.5 });
      await insertSituation("sse-t0-new", { lon: 30.6 });
      await setAge("sse-t0-old", 2 * 24 * 3_600_000); // 2 days — beyond the Tier-0 floor

      const path = `/peer/stream?subscriptionId=${id}`;
      const req = await signed(peer0, "GET", path);
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: req.headers });
      expect(res.status).toBe(200);

      const reader = res.body!.getReader();
      // Collect every matching frame for the window; only the fresh event may appear.
      const collected = await readEvents(reader, 2, 8000, (e) => e.data.includes("sse-t0-"));
      expect(collected.some((e) => e.data.includes("sse-t0-new"))).toBe(true);
      expect(collected.some((e) => e.data.includes("sse-t0-old"))).toBe(false);

      await reader.cancel();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("serves a Tier-1 peer its 30-day SSE window: a 2-day-old entry the Tier-0 floor hides still streams", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const id = await createSub(app, peerA, {
        deliveryMode: "sse",
        priorityOnly: false,
        filter: { bbox: [31, 51, 32, 53] },
      });
      await insertSituation("sse-t1-old", { lon: 31.5 });
      await setAge("sse-t1-old", 2 * 24 * 3_600_000); // 2 days — within the Tier-1 30d window

      const path = `/peer/stream?subscriptionId=${id}`;
      const req = await signed(peerA, "GET", path);
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: req.headers });
      expect(res.status).toBe(200);

      const reader = res.body!.getReader();
      const events = await readEvents(reader, 1, 8000, (e) => e.data.includes("sse-t1-old"));
      expect(events.length).toBeGreaterThan(0);

      await reader.cancel();
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("GET /peer/stream — resuming from a cursor", () => {
  /** Opens the stream at `path` as peer A and collects its events for `ms`. */
  async function streamOf(
    port: number,
    path: string,
    headers: Record<string, string> = {},
    ms = 2_500,
  ): Promise<{ status: number; events: SseEvent[] }> {
    const req = await signed(peerA, "GET", path);
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { ...req.headers, ...headers },
    });
    if (res.status !== 200) return { status: res.status, events: [] };
    const reader = res.body!.getReader();
    const events = await readEvents(reader, Number.POSITIVE_INFINITY, ms);
    await reader.cancel();
    return { status: res.status, events };
  }

  /** The wire cursor of a situation's newest journal entry. */
  async function cursorOf(local: string): Promise<string> {
    const [row] = await sql<{ txid: string; seq: string }[]>`
      SELECT txid::text AS txid, seq::text AS seq FROM conditions.federation_outbox AS o
      WHERE record_id = ${situationId(local)} ORDER BY o.txid DESC, o.seq DESC LIMIT 1`;
    return `${row!.txid}.${row!.seq}`;
  }

  async function setUp(app: Awaited<ReturnType<typeof build>>, lon: number) {
    const id = await createSub(app, peerA, {
      deliveryMode: "sse",
      priorityOnly: false,
      filter: { bbox: [lon - 0.5, 51, lon + 0.5, 53] },
    });
    const first = `resume-${lon}-first`;
    const second = `resume-${lon}-second`;
    await insertSituation(first, { lon });
    await insertSituation(second, { lon: lon + 0.1 });
    return { path: `/peer/stream?subscriptionId=${id}`, first, second };
  }

  it("opens with the journal's epoch and where it starts, then streams after the cursor named", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const { path, first, second } = await setUp(app, 33.5);
      const [journalRow] = await sql<{ epoch: string }[]>`
        SELECT epoch::text AS epoch FROM conditions.federation_journal`;
      if (!journalRow) throw new Error("expected federation_journal row");
      const { epoch } = journalRow;

      const whole = await streamOf(port, path);
      expect(whole.events[0]).toEqual({
        event: "journal",
        data: JSON.stringify({ epoch, cursor: "0.0" }),
      });
      expect(records(whole.events)).toEqual([situationId(first), situationId(second)]);

      const cursor = await cursorOf(first);
      const resumed = await streamOf(port, `${path}&after=${cursor}`);
      expect(JSON.parse(resumed.events[0]!.data)).toEqual({ epoch, cursor });
      expect(records(resumed.events)).toEqual([situationId(second)]);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("delivers a reset without the held ID and reconnects after that reset", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const { path, first, second } = await setUp(app, 37.5);
      const cursor = await cursorOf(second);
      await sql`UPDATE conditions.source_publication SET pending=true WHERE source_id='nl-ndw-events'`;
      const held = await streamOf(port, `${path}&after=${await cursorOf(first)}`);
      expect(records(held.events)).toEqual([]);
      const reset = held.events.find((event) => event.event === "gap");
      expect(reset?.id).toBe(cursor);
      expect(JSON.parse(reset!.data)).toEqual({ cursor, reason: "restricted", reset: true });
      expect(JSON.stringify(held.events)).not.toContain(second);
      await sql`UPDATE conditions.source_publication SET pending=false WHERE source_id='nl-ndw-events'`;
      await publishThenCancel(sql, "after-gap", 37.6);
      const again = await streamOf(port, path, { "last-event-id": cursor });
      const changes = again.events.filter((event) => event.event === "record");
      expect(changes.map((event) => JSON.parse(event.data).entry)).toMatchObject([
        { operation: "create", recordId: situationId("after-gap") },
        { operation: "delete", reason: "cancelled", recordId: situationId("after-gap") },
      ]);
      const tail = await streamOf(port, path, { "last-event-id": changes[0]!.id! });
      expect(records(tail.events)).toEqual([situationId("after-gap")]);
      expect(tail.events.find((event) => event.event === "record")?.id).toBe(changes[1]!.id);
    } finally {
      await sql`UPDATE conditions.source_publication SET pending=false WHERE source_id='nl-ndw-events'`;
      await app.close();
    }
  }, 30_000);

  it("resumes after Last-Event-ID, and after `after` when both are sent", async () => {
    const env = {
      ...enabledEnv,
      OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES: "127.0.0.1,198.51.100.0/24",
    };
    const app = await build({ sql, env, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const { path, first, second } = await setUp(app, 34.5);
      const cursor = await cursorOf(first);

      const byHeader = await streamOf(port, path, {
        "x-forwarded-for": "203.0.113.1, 198.51.100.7",
        "last-event-id": cursor,
      });
      const journal = JSON.parse(byHeader.events[0]!.data);
      expect(journal.cursor).toBe(cursor);
      expect(records(byHeader.events)).toEqual([situationId(second)]);

      // Reconnect through a different edge with a new signature and the id
      // actually delivered on the first connection. Only the gap is new.
      const delivered = byHeader.events.find((event) => event.event === "record")!.id!;
      expect(delivered).toBe(await cursorOf(second));
      await insertSituation("resume-gap", { lon: 34.7 });
      const both = await streamOf(port, `${path}&after=${delivered}`, {
        "x-forwarded-for": "203.0.113.1, 198.51.100.8",
        "last-event-id": cursor,
      });
      expect(JSON.parse(both.events[0]!.data)).toEqual({ epoch: journal.epoch, cursor: delivered });
      expect(records(both.events)).toEqual([situationId("resume-gap")]);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("answers 400 for a malformed cursor in either place", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const { path } = await setUp(app, 35.5);
      expect((await streamOf(port, `${path}&after=abc`)).status).toBe(400);
      expect((await streamOf(port, `${path}&after=`)).status).toBe(400);
      expect((await streamOf(port, path, { "last-event-id": "1.x" })).status).toBe(400);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("says cursorAhead for a cursor the journal has not reached, and streams from the start", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const { path, first, second } = await setUp(app, 36.5);
      const ahead = await streamOf(port, `${path}&after=999999999999.1`);
      expect(ahead.events[0]!.event).toBe("journal");
      expect(JSON.parse(ahead.events[0]!.data)).toMatchObject({
        cursor: "0.0",
        cursorAhead: true,
      });
      expect(records(ahead.events)).toEqual(
        expect.arrayContaining([situationId(first), situationId(second)]),
      );
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("PATCH re-enables a push_disabled subscription (recovery)", () => {
  it("resets status to active and push_failures to 0", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const id = await createSub(app, peerA, {
        deliveryMode: "webhook",
        inboxUrl: "https://peer-a.example.net/inbox",
        filter: { bbox: [4, 50, 6, 54] },
      });
      // Simulate the cron having disabled the channel after repeated failures.
      await sql`UPDATE conditions.federation_subscription
                SET status = 'push_disabled', push_failures = 5 WHERE id = ${id}`;

      const res = await request(app, "PATCH", `/peer/subscriptions/${id}`, {
        body: { inboxUrl: "https://peer-a.example.net/inbox-recovered" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("active");
      expect(res.json().pushFailures).toBe(0);
      expect(res.json().inboxUrl).toBe("https://peer-a.example.net/inbox-recovered");
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("one subscription per delivery target", () => {
  beforeEach(async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
  });

  const webhook = (inboxUrl: string) => ({
    deliveryMode: "webhook",
    inboxUrl,
    filter: { bbox: [4, 50, 6, 54] },
  });

  it("refuses a second pull or a second webhook to one inbox, naming the one held", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const pull = await createSub(app, peerA, { deliveryMode: "pull" });
      const again = await post(app, peerA, {
        deliveryMode: "pull",
        filter: { bbox: [4, 50, 5, 51] },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json().existingId).toBe(pull);

      const hook = await createSub(app, peerA, webhook("https://peer-a.example.net/inbox"));
      const twice = await post(app, peerA, webhook("https://peer-a.example.net/inbox"));
      expect(twice.statusCode).toBe(409);
      expect(twice.json().existingId).toBe(hook);

      // Another inbox, another peer's pull, and streams are each their own.
      expect((await post(app, peerA, webhook("https://peer-a.example.net/other"))).statusCode).toBe(
        201,
      );
      expect((await post(app, peerB, { deliveryMode: "pull" })).statusCode).toBe(201);
      const sse = { deliveryMode: "sse", filter: { bbox: [4, 50, 6, 54], kinds: ["incident"] } };
      expect((await post(app, peerA, sse)).statusCode).toBe(201);
      expect((await post(app, peerA, sse)).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("refuses a patch onto the target of another subscription", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false });
    try {
      const first = await createSub(app, peerA, webhook("https://peer-a.example.net/inbox"));
      const second = await createSub(app, peerA, webhook("https://peer-a.example.net/other"));
      const res = await request(app, "PATCH", `/peer/subscriptions/${second}`, {
        body: { inboxUrl: "https://peer-a.example.net/inbox" },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().existingId).toBe(first);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe("subscription leases", () => {
  const DAY_MS = 86_400_000;
  const T0 = "2026-07-01T00:00:00.000Z";
  const at = (days: number) => new Date(Date.parse(T0) + days * DAY_MS).toISOString();
  let clock = T0;

  beforeEach(async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
    clock = T0;
  });

  it("leases a new subscription for 30 days and renews it with every accepted PATCH", async () => {
    expect(SUBSCRIPTION_LEASE_SEC).toBe(30 * 86_400);
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => clock });
    try {
      const created = await post(app, peerA, { deliveryMode: "pull" });
      expect(created.statusCode).toBe(201);
      const { id, expiresAt } = created.json();
      expect(expiresAt).toBe(at(30));

      clock = at(20);
      const listed = await request(app, "GET", "/peer/subscriptions");
      expect(listed.json().subscriptions.map((s: { expiresAt: string }) => s.expiresAt)).toEqual([
        at(30),
      ]);
      // A PATCH that changes nothing renews it all the same.
      const renewed = await request(app, "PATCH", `/peer/subscriptions/${id}`, { body: {} });
      expect(renewed.statusCode).toBe(200);
      expect(renewed.json().expiresAt).toBe(at(50));
    } finally {
      await app.close();
    }
  }, 30_000);

  it("treats a subscription whose lease ran out as gone, and lets the peer create it again", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => clock });
    try {
      const id = await createSub(app, peerA, { deliveryMode: "pull" });
      clock = at(30);
      for (const method of ["GET", "PATCH", "DELETE"] as const) {
        const res = await request(
          app,
          method,
          `/peer/subscriptions/${id}`,
          method === "PATCH" ? { body: {} } : undefined,
        );
        expect(res.statusCode, method).toBe(404);
      }
      const listed = await request(app, "GET", "/peer/subscriptions");
      expect(listed.json().subscriptions).toEqual([]);
      const stream = await request(app, "GET", `/peer/stream?subscriptionId=${id}`);
      expect(stream.statusCode).toBe(404);

      // Still stored, but it does not answer 409 for the one created again.
      const again = await post(app, peerA, { deliveryMode: "pull" });
      expect(again.statusCode).toBe(201);
      expect(again.json().expiresAt).toBe(at(60));
      const rows = await sql<{ id: string }[]>`SELECT id FROM conditions.federation_subscription`;
      expect(rows.map((r) => r.id)).toEqual([again.json().id]);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("deletes only the subscriptions whose lease ran out", async () => {
    const app = await build({ sql, env: enabledEnv, logger: false, now: () => clock });
    try {
      const old = await createSub(app, peerA, { deliveryMode: "pull" });
      clock = at(10);
      const fresh = await createSub(app, peerA, {
        deliveryMode: "webhook",
        inboxUrl: "https://peer-a.example.net/inbox",
        filter: { bbox: [4, 50, 6, 54] },
      });
      expect(await expireSubscriptions(sql, at(29))).toEqual([]);
      expect(await expireSubscriptions(sql, at(30))).toEqual([{ id: old, peerId: "peer-a" }]);
      const rows = await sql<{ id: string }[]>`SELECT id FROM conditions.federation_subscription`;
      expect(rows.map((r) => r.id)).toEqual([fresh]);
    } finally {
      await app.close();
    }
  }, 30_000);
});

/** Stores one of this instance's situations, which the capture journals. */
async function insertSituation(local: string, opts: OwnSituationOptions): Promise<void> {
  await storeSituation(sql, ownSituation(local, opts));
}

/** Backdates a situation's journal entries to `msAgo` before the real clock
 *  (the SSE handler floors against the real clock — no injected `now` here). */
async function setAge(local: string, msAgo: number): Promise<void> {
  await setOutboxAge(sql, situationId(local), msAgo, new Date().toISOString());
}

type App = Awaited<ReturnType<typeof build>>;

async function request(
  app: App,
  method: "GET" | "PATCH" | "DELETE",
  path: string,
  { key = peerA, body }: { key?: InstanceKey; body?: unknown } = {},
) {
  return app.inject({ method, url: path, ...(await signed(key, method, path, body)) });
}

async function post(app: App, key: InstanceKey, input: unknown) {
  const url = "/peer/subscriptions";
  return app.inject({ method: "POST", url, ...(await signed(key, "POST", url, input)) });
}

/** Creates a subscription via the signed route and returns its id. */
async function createSub(app: App, key: InstanceKey, input: unknown): Promise<string> {
  const res = await post(app, key, input);
  if (res.statusCode !== 201) throw new Error(`create failed: ${res.statusCode} ${res.payload}`);
  const { id } = res.json();
  expect(id).toBeTypeOf("string");
  return id;
}

interface SseEvent {
  event?: string;
  id?: string;
  data: string;
}

const records = (events: SseEvent[]) =>
  events
    .filter((e) => e.event === "record")
    .map((e) => (JSON.parse(e.data) as { entry: OutboxEntry }).entry.recordId);

/** Reads SSE frames until `count` events match `predicate` (or a byte timeout). */
async function readEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
  timeoutMs: number,
  predicate: (e: SseEvent) => boolean = () => true,
): Promise<SseEvent[]> {
  const decoder = new TextDecoder();
  let buffer = "";
  const matched: SseEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (matched.length < count && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), deadline - Date.now()),
      ),
    ]);
    if (chunk.done || chunk.value === undefined) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      if (frame.startsWith(":")) continue; // heartbeat
      const event: SseEvent = { data: "" };
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event.event = line.slice(6).trim();
        else if (line.startsWith("id:")) event.id = line.slice(3).trim();
        else if (line.startsWith("data:")) event.data += line.slice(5).trim();
      }
      if (event.data && predicate(event)) matched.push(event);
    }
  }
  return matched;
}
