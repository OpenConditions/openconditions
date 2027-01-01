import { SecretsKey } from "@openconditions/core/server";
import { openSourcePublication, publishSources, tombstoneRecords } from "@openconditions/storage";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryNonceStore, verifyMessage } from "../http-signature.js";
import { type InstanceKey, loadActiveKeys, maintainInstanceKey } from "../keys.js";
import { encodeOutboxCursor, OUTBOX_PAGE_MAX_ENTRY_BYTES, readOutbox } from "../outbox.js";
import { blockPeer, unblockPeer } from "../peer-blocklist.js";
import {
  type DisabledPush,
  deliverWebhook,
  PUSH_FAILURE_THRESHOLD,
  runWebhookDeliveryCycle,
} from "../push.js";
import { createInMemoryRateLimiter } from "../rate.js";
import type { OutboxEntry } from "../record-filter.js";
import {
  createSubscription,
  type FederationSubscription,
  getSubscription,
  updateSubscription,
} from "../subscriptions.js";
import {
  incidentDraft,
  journalFrontier,
  roadworksDraft,
  situationId,
  startDatabase,
  writeCtx,
  writeOwn,
} from "./record-fixtures.integration.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let db: Awaited<ReturnType<typeof startDatabase>>;
let sql: postgres.Sql;
let signingKey: InstanceKey;

// Subscription leases are compared with the PostgreSQL clock.
const NOW = new Date().toISOString();
const INBOX_URL = "https://peer.example.org/inbox";
const PARTOF = "https://conditions.example.org/peer/outbox";
const PEER_ID = "oc-neighbor";

interface CapturedPush {
  body: Buffer;
  items: OutboxEntry[];
  cursor: string;
  signatureOk: boolean;
}

/** A mock peer inbox: verifies the RFC-9421 signature over the received bytes,
 *  records the page and returns the given status. */
function mockInbox(status: number): {
  fetchImpl: typeof fetch;
  captured: CapturedPush[];
} {
  const captured: CapturedPush[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = Buffer.from((init?.body as Buffer) ?? Buffer.alloc(0));
    const headers = init?.headers as Record<string, string>;
    const verified = await verifyMessage({
      method: "POST",
      url: INBOX_URL,
      headers,
      body,
      resolvePublicKey: async (keyId) => (keyId === signingKey.keyId ? signingKey.publicKey : null),
      nonceStore: new InMemoryNonceStore(),
    });
    const page = JSON.parse(body.toString("utf8")) as {
      orderedItems: OutboxEntry[];
      highWaterMark: string;
    };
    captured.push({
      body,
      items: page.orderedItems,
      cursor: page.highWaterMark,
      signatureOk: verified.ok,
    });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, captured };
}

/** The wire composite cursor of a journalled situation's (latest) entry. */
async function cursorOfObject(local: string): Promise<string> {
  const [row] = await sql<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox o
    WHERE record_id = ${situationId(local)}
    ORDER BY o.txid DESC, o.seq DESC LIMIT 1`;
  return encodeOutboxCursor({ txid: row!.txid, seq: Number(row!.seq) });
}

/** The local part of an entry's record id, the name a test wrote it under. */
const localOf = ({ recordId = "" }: OutboxEntry) => recordId.slice(recordId.lastIndexOf(":") + 1);

/**
 * Writes this instance's own situation: an incident (a priority entry) by
 * default, or roadworks whose lane closure lies in a later phase (not one).
 */
async function insertEvent(
  local: string,
  opts: { kind?: "incident" | "roadworks"; lon?: number } = {},
): Promise<void> {
  const over = { lon: opts.lon ?? 5.1 };
  const draft =
    (opts.kind ?? "incident") === "incident"
      ? incidentDraft(local, over)
      : roadworksDraft(local, over);
  await writeOwn(sql, draft);
}

/** Creates a webhook subscription whose cursor starts at the current frontier
 *  (so only this test's later inserts are in scope). */
async function webhookSubFromNow(opts: {
  priorityOnly: boolean;
  bbox: [number, number, number, number];
  kinds?: string[];
  peerId?: string;
  inboxUrl?: string;
}): Promise<FederationSubscription> {
  const sub = await createSubscription(
    sql,
    opts.peerId ?? PEER_ID,
    {
      deliveryMode: "webhook",
      inboxUrl: opts.inboxUrl ?? INBOX_URL,
      priorityOnly: opts.priorityOnly,
      filter: { bbox: opts.bbox, ...(opts.kinds ? { kinds: opts.kinds } : {}) },
    },
    NOW,
  );
  const start = encodeOutboxCursor(await journalFrontier(sql));
  await sql`UPDATE conditions.federation_subscription SET cursor = ${start} WHERE id = ${sub.id}`;
  return (await getSubscription(sql, sub.id, NOW))!;
}

beforeAll(async () => {
  db = await startDatabase();
  sql = db.sql;
  const secrets = SecretsKey.parse(TEST_SECRETS_KEY);
  await maintainInstanceKey(sql, secrets, NOW, "oc-test");
  const [active] = await loadActiveKeys(sql, secrets, NOW);
  if (!active) throw new Error("expected active signing key");
  signingKey = active;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

// A peer holds one webhook per inbox: each test subscribes afresh.
beforeEach(async () => {
  await sql`DELETE FROM conditions.federation_subscription`;
});

describe("deliverWebhook — signed page, cursor advance, priority gating", () => {
  it("defers a page over budget without contacting the peer or losing its position", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [10, 51, 11, 53] });
    await insertEvent("push-budget", { lon: 10.5 });
    const { fetchImpl, captured } = mockInbox(200);
    const attempt = () =>
      deliverWebhook(sql, sub, { signingKey, fetchImpl, partOf: PARTOF, now: NOW });
    await sql`INSERT INTO conditions.instance_state (revision, capacity)
      VALUES (1,'{"peerEgressPerDay":1}') ON CONFLICT (id) DO UPDATE SET capacity=excluded.capacity`;
    try {
      expect(await attempt()).toMatchObject({ status: "deferred", httpStatus: 429 });
      expect(captured).toHaveLength(0);
      expect(await getSubscription(sql, sub.id, NOW)).toMatchObject({
        cursor: sub.cursor,
        pushFailures: 0,
      });
    } finally {
      await sql`UPDATE conditions.instance_state SET capacity='{}'`;
    }
    expect((await attempt()).status).toBe("delivered");
    expect(captured[0]!.items.map(localOf)).toEqual(["push-budget"]);
  });

  it("POSTs a signed page and advances the cursor to the page frontier on 2xx", async () => {
    const bbox: [number, number, number, number] = [10.0, 51.0, 11.0, 53.0];
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox });
    await insertEvent("push-a", { kind: "incident", lon: 10.5 });
    await insertEvent("push-b", { kind: "incident", lon: 10.6 });

    const { fetchImpl, captured } = mockInbox(200);
    const outcome = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
    });

    expect(outcome.status).toBe("delivered");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.signatureOk).toBe(true);
    expect(captured[0]!.items.map(localOf)).toEqual(["push-a", "push-b"]);

    const after = await getSubscription(sql, sub.id, NOW);
    expect(after!.cursor).toBe(captured[0]!.cursor);
    expect(after!.pushFailures).toBe(0);
  }, 30_000);

  it("retries a closure before the cancellation whose transaction started first", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox: [4, 50, 6, 54] });
    const source = "nl-ndw-events";
    const local = "inverted";
    await sql.begin(async (tx) => {
      await tx`SELECT pg_current_xact_id()`;
      await insertEvent(local);
      const publication = await openSourcePublication(tx, [source]);
      await tombstoneRecords(
        publication,
        source,
        "situation",
        [situationId(local)],
        "cancelled",
        writeCtx(NOW),
      );
    });
    const send = async (status: number) => {
      const current = (await getSubscription(sql, sub.id, NOW))!;
      const { fetchImpl, captured } = mockInbox(status);
      await deliverWebhook(sql, current, {
        signingKey,
        fetchImpl,
        partOf: PARTOF,
        now: NOW,
        limit: 1,
      });
      expect(captured[0]?.signatureOk).toBe(true);
      return captured[0]!;
    };
    const lost = await send(502);
    expect(lost.items).toMatchObject([{ operation: "create" }]);
    expect((await getSubscription(sql, sub.id, NOW))?.cursor).toBe(sub.cursor);
    expect((await send(200)).body).toEqual(lost.body);
    const end = await send(200);
    expect(end.items).toMatchObject([{ operation: "delete", reason: "cancelled" }]);
    expect((await getSubscription(sql, sub.id, NOW))?.cursor).toBe(end.cursor);
  });

  it("exits the priority channel without declaring an authoritative withdrawal", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox: [4, 50, 6, 54] });
    await insertEvent("changing-priority");
    await insertEvent("changing-priority", { kind: "roadworks" });
    const { fetchImpl, captured } = mockInbox(200);
    await deliverWebhook(sql, sub, { signingKey, fetchImpl, partOf: PARTOF, now: NOW });
    const entries = captured[0]!.items;
    expect(entries.map((e) => e.operation)).toEqual(["create", "exit"]);
    expect(entries[1]).toMatchObject({
      recordId: situationId("changing-priority"),
      kind: "incident",
    });
    expect(entries[1]).not.toHaveProperty("record");
    expect(entries[1]).not.toHaveProperty("tombstone");
    expect(captured[0]!.body.toString()).not.toContain("roadworks");
  });

  it("under priorityOnly, a non-priority matching event is NOT pushed and the cursor never advances past it", async () => {
    // The exact skip the review caught: the filter's kinds allow BOTH, priorityOnly
    // restricts the push CHANNEL to priority entries. A trailing non-priority matching
    // event must NOT be pushed AND the push cursor must stop on the priority
    // event, never jumping past the non-priority one (whose completeness is pull).
    const bbox: [number, number, number, number] = [12.0, 51.0, 13.0, 53.0];
    const filter = { bbox, kinds: ["incident", "roadworks"] };
    const sub = await webhookSubFromNow({ priorityOnly: true, ...filter });

    // X (priority) FIRST, then Y (non-priority) — Y trails X in the journal.
    await insertEvent("pri-closure", { kind: "incident", lon: 12.4 });
    await insertEvent("pri-works", { kind: "roadworks", lon: 12.5 });
    const closureCursor = await cursorOfObject("pri-closure");

    const { fetchImpl, captured } = mockInbox(200);
    const outcome = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
    });

    // Only the closure is pushed; the roadwork is NOT.
    expect(outcome.status).toBe("delivered");
    expect(captured[0]!.items.map(localOf)).toEqual(["pri-closure"]);

    // The push cursor stops ON the closure — NOT past the trailing roadwork.
    const after = await getSubscription(sql, sub.id, NOW);
    expect(after!.cursor).toBe(closureCursor);

    // Completeness: the peer's OWN pull (not priorityOnly) from its start cursor
    // returns BOTH — the non-priority roadwork is never lost.
    const pull = await readOutbox(sql, { after: sub.cursor, filter, now: NOW, limit: 500 });
    expect(pull.orderedItems.map(localOf)).toEqual(["pri-closure", "pri-works"]);
  }, 30_000);

  it("does not starve behind a long run of non-priority events (SQL-level restriction)", async () => {
    const bbox: [number, number, number, number] = [22.0, 51.0, 23.0, 53.0];
    const filter = { bbox, kinds: ["incident", "roadworks"] };
    const sub = await webhookSubFromNow({ priorityOnly: true, ...filter });

    // Three non-priority events then one priority, delivered with limit=2 — a
    // post-filter approach would starve (scan 2 roadworks, keep none, re-scan);
    // the SQL restriction reaches the closure regardless of the limit.
    await insertEvent("starve-w1", { kind: "roadworks", lon: 22.1 });
    await insertEvent("starve-w2", { kind: "roadworks", lon: 22.2 });
    await insertEvent("starve-w3", { kind: "roadworks", lon: 22.3 });
    await insertEvent("starve-closure", { kind: "incident", lon: 22.4 });

    const { fetchImpl, captured } = mockInbox(200);
    const outcome = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 2,
    });
    expect(outcome.status).toBe("delivered");
    expect(captured[0]!.items.map(localOf)).toEqual(["starve-closure"]);
  }, 30_000);

  it("under priorityOnly, still pushes the retraction of a non-priority record", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox: [26.0, 51.0, 27.0, 53.0] });
    await insertEvent("retract-works", { kind: "roadworks", lon: 26.5 });
    await publishSources(sql, ["nl-ndw-events"], (publication) =>
      tombstoneRecords(
        publication,
        "nl-ndw-events",
        "situation",
        [situationId("retract-works")],
        "withdrawn",
        writeCtx(),
      ),
    );

    const { fetchImpl, captured } = mockInbox(200);
    const outcome = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
    });
    expect(outcome.status).toBe("delivered");
    expect(captured[0]!.items).toEqual([
      expect.objectContaining({
        recordId: situationId("retract-works"),
        operation: "delete",
        reason: "withdrawn",
      }),
    ]);
  }, 30_000);
});

describe("deliverWebhook — priorityRestricted self-describing marker", () => {
  it("stamps priorityRestricted:true on a priorityOnly pushed page", async () => {
    const bbox: [number, number, number, number] = [40.0, 51.0, 41.0, 53.0];
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox });
    await insertEvent("mark-pri", { kind: "incident", lon: 40.5 });

    const { fetchImpl, captured } = mockInbox(200);
    await deliverWebhook(sql, sub, { signingKey, fetchImpl, partOf: PARTOF, now: NOW });

    const page = JSON.parse(captured[0]!.body.toString("utf8")) as { priorityRestricted?: boolean };
    expect(page.priorityRestricted).toBe(true);
  }, 30_000);

  it("does NOT set priorityRestricted on a full-fidelity (priorityOnly:false) push", async () => {
    const bbox: [number, number, number, number] = [42.0, 51.0, 43.0, 53.0];
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox });
    await insertEvent("mark-full", { kind: "incident", lon: 42.5 });

    const { fetchImpl, captured } = mockInbox(200);
    await deliverWebhook(sql, sub, { signingKey, fetchImpl, partOf: PARTOF, now: NOW });

    const page = JSON.parse(captured[0]!.body.toString("utf8")) as { priorityRestricted?: boolean };
    expect(page.priorityRestricted ?? false).toBe(false);
  }, 30_000);

  it("the pull /peer/outbox page NEVER sets priorityRestricted (it is complete)", async () => {
    const bbox: [number, number, number, number] = [44.0, 51.0, 45.0, 53.0];
    const filter = { bbox };
    const start = encodeOutboxCursor(await journalFrontier(sql));
    await insertEvent("mark-pull", { kind: "incident", lon: 44.5 });

    const pull = await readOutbox(sql, { after: start, filter, now: NOW, limit: 500 });
    expect(pull.orderedItems.map(localOf)).toContain("mark-pull");
    expect((pull as { priorityRestricted?: boolean }).priorityRestricted).toBeUndefined();
  }, 30_000);
});

describe("deliverWebhook — the journal's epoch", () => {
  it("states the journal's epoch on the pushed page", async () => {
    const bbox: [number, number, number, number] = [46.0, 51.0, 47.0, 53.0];
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox });
    await insertEvent("epoch-pushed", { kind: "incident", lon: 46.5 });

    const { fetchImpl, captured } = mockInbox(200);
    await deliverWebhook(sql, sub, { signingKey, fetchImpl, partOf: PARTOF, now: NOW });

    const [row] = await sql<{ epoch: string }[]>`
      SELECT epoch::text AS epoch FROM conditions.federation_journal`;
    expect(row?.epoch).toBeDefined();
    const page = JSON.parse(captured[0]!.body.toString("utf8")) as { epoch?: string };
    expect(page.epoch).toBe(row?.epoch);
  }, 30_000);

  it("sets a push cursor ahead of the journal back to the start without pushing", async () => {
    const bbox: [number, number, number, number] = [48.0, 51.0, 49.0, 53.0];
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox });
    await insertEvent("epoch-ahead", { kind: "incident", lon: 48.5 });
    await sql`
      UPDATE conditions.federation_subscription SET cursor = '900000000000.1' WHERE id = ${sub.id}`;
    const ahead = (await getSubscription(sql, sub.id, NOW))!;

    const { fetchImpl, captured } = mockInbox(200);
    const outcome = await deliverWebhook(sql, ahead, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
    });
    expect(outcome).toEqual({ status: "reset" });
    expect(captured).toHaveLength(0);
    const reset = (await getSubscription(sql, sub.id, NOW))!;
    expect(reset.cursor).toBe("0.0");
    expect(reset.revision).toBe(ahead.revision + 1);

    // The next delivery pushes from the start.
    const again = await deliverWebhook(sql, reset, {
      signingKey,
      fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 500,
    });
    expect(again.status).toBe("delivered");
    expect(captured[0]!.items.map(localOf)).toContain("epoch-ahead");
  }, 30_000);
});

describe("deliverWebhook — failure disables push after the threshold", () => {
  it("increments push_failures on 5xx and flips to push_disabled at the threshold", async () => {
    const bbox: [number, number, number, number] = [14.0, 51.0, 15.0, 53.0];
    let sub = await webhookSubFromNow({ priorityOnly: false, bbox });
    await insertEvent("fail-a", { lon: 14.5 });

    const cursorBefore = sub.cursor;
    const { fetchImpl } = mockInbox(500);
    for (let i = 1; i <= PUSH_FAILURE_THRESHOLD; i++) {
      const outcome = await deliverWebhook(sql, sub, {
        signingKey,
        fetchImpl,
        partOf: PARTOF,
        now: NOW,
      });
      sub = (await getSubscription(sql, sub.id, NOW))!;
      expect(sub.pushFailures).toBe(i);
      // Cursor never advances on failure — the peer's pull catch-up stays gap-free.
      expect(sub.cursor).toBe(cursorBefore);
      if (i < PUSH_FAILURE_THRESHOLD) {
        expect(outcome.status).toBe("failed");
        expect(sub.status).toBe("active");
      } else {
        expect(outcome.status).toBe("disabled");
        expect(sub.status).toBe("push_disabled");
      }
    }
  }, 30_000);
});

describe("deliverWebhook — priorityOnly=false is full-fidelity; push and pull share the cursor", () => {
  it("a dropped push falls back to a pull catch-up with no gap and no double-delivery", async () => {
    const bbox: [number, number, number, number] = [16.0, 51.0, 17.0, 53.0];
    const filter = { bbox };
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox });
    const startCursor = sub.cursor;

    // Four matching events, in order.
    await insertEvent("share-a", { lon: 16.1 });
    await insertEvent("share-b", { lon: 16.2 });
    await insertEvent("share-c", { lon: 16.3 });
    await insertEvent("share-d", { lon: 16.4 });

    // First push (limit 2) is ACKED: the peer receives [a,b] and stores the
    // page frontier as the last cursor it saw.
    const first = mockInbox(200);
    const out1 = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl: first.fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 2,
    });
    expect(out1.status).toBe("delivered");
    const peerLastCursor = first.captured[0]!.cursor; // the cursor the peer saw
    expect(first.captured[0]!.items.map(localOf)).toEqual(["share-a", "share-b"]);

    // Second push is DROPPED (inbox 5xx): the publisher does NOT advance the
    // cursor, so nothing is acked past [a,b].
    const sub2 = (await getSubscription(sql, sub.id, NOW))!;
    const second = mockInbox(503);
    const out2 = await deliverWebhook(sql, sub2, {
      signingKey,
      fetchImpl: second.fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 2,
    });
    expect(out2.status).toBe("failed");
    const afterDrop = await getSubscription(sql, sub.id, NOW);
    expect(afterDrop!.cursor).toBe(peerLastCursor); // unchanged past the acked page

    // FALLBACK: the peer pulls /peer/outbox from the last cursor it saw. It gets
    // EXACTLY the events it missed, in order — no gap, no double-delivery.
    const pull = await readOutbox(sql, { after: peerLastCursor, filter, now: NOW, limit: 500 });
    expect(pull.orderedItems.map(localOf)).toEqual(["share-c", "share-d"]);

    // A pull from the original start returns the complete sequence.
    const all = await readOutbox(sql, { after: startCursor, filter, now: NOW, limit: 500 });
    expect(all.orderedItems.map(localOf)).toEqual(["share-a", "share-b", "share-c", "share-d"]);
  }, 30_000);
});

describe("deliverWebhook — priorityOnly push (priority) + peer pull (all) = every event once", () => {
  it("a dropped priority push re-pushes; the peer's independent pull covers everything", async () => {
    const bbox: [number, number, number, number] = [24.0, 51.0, 25.0, 53.0];
    const filter = { bbox, kinds: ["incident", "roadworks"] };
    const sub = await webhookSubFromNow({ priorityOnly: true, ...filter });

    // Priority and non-priority matching events, interleaved.
    await insertEvent("mix-p1", { kind: "incident", lon: 24.1 });
    await insertEvent("mix-n1", { kind: "roadworks", lon: 24.2 });
    await insertEvent("mix-p2", { kind: "incident", lon: 24.3 });
    await insertEvent("mix-n2", { kind: "roadworks", lon: 24.4 });

    // First priority push (limit 1 priority) is ACKED → P1 delivered, cursor→P1.
    const first = mockInbox(200);
    const out1 = await deliverWebhook(sql, sub, {
      signingKey,
      fetchImpl: first.fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 1,
    });
    expect(out1.status).toBe("delivered");
    expect(first.captured[0]!.items.map(localOf)).toEqual(["mix-p1"]);

    // Second priority push (P2) is DROPPED → cursor NOT advanced past P1.
    const afterAck = (await getSubscription(sql, sub.id, NOW))!;
    const cursorAfterAck = afterAck.cursor;
    const second = mockInbox(500);
    const out2 = await deliverWebhook(sql, afterAck, {
      signingKey,
      fetchImpl: second.fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 1,
    });
    expect(out2.status).toBe("failed");
    expect(second.captured[0]!.items.map(localOf)).toEqual(["mix-p2"]);
    const afterDrop = (await getSubscription(sql, sub.id, NOW))!;
    expect(afterDrop.cursor).toBe(cursorAfterAck); // priority cursor unadvanced

    // A re-push from the unadvanced cursor re-sends P2 (idempotent) — no priority
    // event is lost by the drop.
    const retry = mockInbox(200);
    const out3 = await deliverWebhook(sql, afterDrop, {
      signingKey,
      fetchImpl: retry.fetchImpl,
      partOf: PARTOF,
      now: NOW,
      limit: 1,
    });
    expect(out3.status).toBe("delivered");
    expect(retry.captured[0]!.items.map(localOf)).toEqual(["mix-p2"]);

    // COMPLETENESS: the peer's OWN pull (independent cursor, NOT priorityOnly)
    // returns every matching event — priority AND non-priority — exactly once.
    const pull = await readOutbox(sql, { after: sub.cursor, filter, now: NOW, limit: 500 });
    expect(pull.orderedItems.map(localOf)).toEqual(["mix-p1", "mix-n1", "mix-p2", "mix-n2"]);
  }, 30_000);
});

describe("subscription edits during delivery", () => {
  it.each([200, 503])(
    "discards an obsolete %i completion and tries the repaired inbox",
    async (status) => {
      let sub = await webhookSubFromNow({ priorityOnly: true, bbox: [10, 40, 12, 60] });
      await insertEvent(`repair-${status}`, { lon: 10.5 });
      await sql`UPDATE conditions.federation_subscription SET push_failures = 4 WHERE id = ${sub.id}`;
      sub = (await getSubscription(sql, sub.id, NOW))!;
      const started = deferred<void>();
      const response = deferred<Response>();
      const pending = deliverWebhook(sql, sub, {
        signingKey,
        partOf: PARTOF,
        now: NOW,
        fetchImpl: async () => {
          started.resolve();
          return response.promise;
        },
      });
      await started.promise;
      const repaired = await updateSubscription(
        sql,
        sub,
        { inboxUrl: "https://repaired.example.org/inbox" },
        new Date(Date.parse(NOW) + 60_000).toISOString(),
      );
      response.resolve(new Response(null, { status }));
      expect(await pending).toEqual({ status: "obsolete" });
      expect(await getSubscription(sql, sub.id, NOW)).toEqual(repaired);
      const destinations: string[] = [];
      const outcome = await deliverWebhook(sql, repaired!, {
        signingKey,
        partOf: PARTOF,
        now: NOW,
        fetchImpl: async (url) => {
          destinations.push(String(url));
          return new Response(null, { status: 200 });
        },
      });
      expect(outcome.status).toBe("delivered");
      expect(destinations).toEqual(["https://repaired.example.org/inbox"]);
    },
  );

  it.each(["during", "after"])(
    "does not apply a deferred inbox's wait to a repair %s the request",
    async (when) => {
      const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
      await insertEvent(`repair-deferred-${when}`);
      const backoff = new Map<string, number>();
      const destinations: string[] = [];
      const repaired = "https://repaired.example.org/inbox";
      const repair = () => updateSubscription(sql, sub, { inboxUrl: repaired }, NOW);
      const cycle = () =>
        runWebhookDeliveryCycle(sql, {
          signingKey,
          partOf: PARTOF,
          now: NOW,
          backoff,
          fetchImpl: async (url) => {
            destinations.push(String(url));
            if (String(url) === repaired) return new Response(null, { status: 200 });
            if (when === "during") await repair();
            return new Response(null, { status: 429, headers: { "retry-after": "120" } });
          },
        });
      expect(await cycle()).toMatchObject({ attempted: 1, deferred: 1 });
      if (when === "after") await repair();
      expect(await cycle()).toMatchObject({ attempted: 1, delivered: 1 });
      expect(destinations).toEqual([INBOX_URL, repaired]);
      expect(backoff.size).toBe(0);
    },
  );

  it("preserves disjoint concurrent edits and rejects stale empty-scan advancement", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: true, bbox: [10, 40, 12, 60] });
    await insertEvent("empty-stale", { lon: 20 });
    await Promise.all([
      updateSubscription(sql, sub, { inboxUrl: "https://repaired.example.org/inbox" }, NOW),
      updateSubscription(sql, sub, { priorityOnly: false }, NOW),
    ]);
    const current = (await getSubscription(sql, sub.id, NOW))!;
    expect(current).toMatchObject({
      inboxUrl: "https://repaired.example.org/inbox",
      priorityOnly: false,
      revision: sub.revision + 2,
    });
    const outcome = await deliverWebhook(sql, sub, {
      signingKey,
      partOf: PARTOF,
      now: NOW,
      fetchImpl: async () => {
        throw new Error("empty scan must not post");
      },
    });
    expect(outcome.status).toBe("obsolete");
    expect(await getSubscription(sql, sub.id, NOW)).toEqual(current);
  });
});

describe("runWebhookDeliveryCycle — an inbox that does not answer", () => {
  it("delays no other peer, and is asked once at a time", async () => {
    const all = { priorityOnly: false, bbox: [4, 50, 6, 54] as [number, number, number, number] };
    const of = (peerId: string, path: string) =>
      webhookSubFromNow({ ...all, peerId, inboxUrl: `https://${peerId}/${path}` });
    await of("dead.example.org", "one");
    await of("dead.example.org", "two");
    await of("live.example.org", "one");
    await insertEvent("unanswered-1");
    const asked: string[] = [];
    let giveUp = () => {};
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(`${url.hostname}${url.pathname}`);
      if (url.hostname === "dead.example.org") {
        await new Promise<void>((_, reject) => {
          giveUp = () => reject(new Error("timed out"));
        });
      }
      return new Response(null, { status: 200 });
    };
    const busy = new Set<string>();
    const cycle = () =>
      runWebhookDeliveryCycle(sql, { signingKey, fetchImpl, partOf: PARTOF, now: NOW, busy });
    const first = cycle();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked.sort()).toEqual(["dead.example.org/one", "live.example.org/one"]);
    await vi.waitFor(() => expect([...busy]).toEqual(["dead.example.org"]));
    // The next cycle reaches the peer that answers while the first still waits for the other.
    await insertEvent("unanswered-2");
    expect(await cycle()).toMatchObject({ attempted: 1, delivered: 1 });
    expect(asked.filter((url) => url.startsWith("dead"))).toEqual(["dead.example.org/one"]);
    giveUp();
    await vi.waitFor(() => expect(asked).toContain("dead.example.org/two"));
    giveUp();
    expect(await first).toMatchObject({ attempted: 3, delivered: 1, failed: 2 });
    expect(busy.size).toBe(0);
  }, 30_000);
});

describe("runWebhookDeliveryCycle — who is pushed what", () => {
  const options = (fetchImpl: typeof fetch, floorFor: (peerId: string) => string | null) => ({
    signingKey,
    fetchImpl,
    partOf: PARTOF,
    now: NOW,
    floorFor,
  });

  it("pushes a subscriber nothing older than its window, and nothing once unpinned or blocked", async () => {
    await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await insertEvent("window-old");
    await sql`
      UPDATE conditions.federation_outbox SET created_at = now() - interval '3 days'
       WHERE record_id = ${situationId("window-old")}`;
    await insertEvent("window-new");
    const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString();

    const unpinned = mockInbox(200);
    expect(
      await runWebhookDeliveryCycle(
        sql,
        options(unpinned.fetchImpl, () => null),
      ),
    ).toMatchObject({ attempted: 0 });
    await blockPeer(sql, { peerId: PEER_ID, createdBy: "test", now: NOW });
    const blocked = mockInbox(200);
    expect(await runWebhookDeliveryCycle(sql, options(blocked.fetchImpl, dayAgo))).toMatchObject({
      attempted: 0,
    });
    expect([...unpinned.captured, ...blocked.captured]).toEqual([]);

    await unblockPeer(sql, PEER_ID);
    const pinned = mockInbox(200);
    expect(await runWebhookDeliveryCycle(sql, options(pinned.fetchImpl, dayAgo))).toMatchObject({
      attempted: 1,
      delivered: 1,
    });
    expect(pinned.captured.flatMap((push) => push.items.map(localOf))).toEqual(["window-new"]);
  });

  it("waits out an inbox that asks it to retry later, counting no failure", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await insertEvent("throttled");
    const answers = [
      new Response(null, { status: 429, headers: { "retry-after": "30" } }),
      new Response(null, { status: 503, headers: { "retry-after": "30" } }),
      new Response(null, { status: 200 }),
    ];
    const fetchImpl = (async () => answers.shift()!) as unknown as typeof fetch;
    const backoff = new Map<string, number>();
    const at = (sec: number) => new Date(Date.parse(NOW) + sec * 1000).toISOString();
    const cycle = (sec: number) =>
      runWebhookDeliveryCycle(sql, {
        signingKey,
        fetchImpl,
        partOf: PARTOF,
        now: at(sec),
        backoff,
      });

    expect(await cycle(0)).toMatchObject({ attempted: 1, delivered: 0, failed: 0, deferred: 1 });
    // A lease renewal changes the revision, but the inbox still asked us to wait.
    await updateSubscription(sql, sub, {}, at(5));
    expect(await cycle(10)).toMatchObject({ attempted: 0 });
    expect(await cycle(31)).toMatchObject({ attempted: 1, deferred: 1 });
    expect(await getSubscription(sql, sub.id, NOW)).toMatchObject({
      pushFailures: 0,
      status: "active",
      cursor: sub.cursor,
    });
    expect(await cycle(62)).toMatchObject({ attempted: 1, delivered: 1 });
    expect(answers).toEqual([]);
  });

  it("forgets deleted and elapsed retry deadlines while retaining live ones", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await insertEvent("deleted-retry");
    const backoff = new Map<string, number>();
    const cycle = () =>
      runWebhookDeliveryCycle(sql, {
        signingKey,
        partOf: PARTOF,
        now: NOW,
        backoff,
        fetchImpl: async () =>
          new Response(null, { status: 429, headers: { "retry-after": "120" } }),
      });
    expect(await cycle()).toMatchObject({ deferred: 1 });
    const deadline = Date.parse(NOW) + 120_000;
    backoff.set("elapsed", Date.parse(NOW));
    expect(await cycle()).toMatchObject({ attempted: 0 });
    expect([...backoff]).toEqual([[sub.id, deadline]]);
    await sql`DELETE FROM conditions.federation_subscription WHERE id = ${sub.id}`;
    expect(await cycle()).toMatchObject({ attempted: 0 });
    expect(backoff.size).toBe(0);
  });

  it("pushes a run larger than one page over several cycles, moving the cursor page by page", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    const names = Array.from({ length: 9 }, (_, i) => `bulky-${i}`);
    const headline = [{ lang: "nl", text: "x".repeat(250_000) }];
    for (const name of names) await writeOwn(sql, incidentDraft(name, { lon: 5.1, headline }));
    await writeOwn(
      sql,
      incidentDraft("oversized", {
        lon: 5.1,
        headline: [{ lang: "nl", text: "x".repeat(OUTBOX_PAGE_MAX_ENTRY_BYTES) }],
      }),
    );
    await insertEvent("after-oversized");

    const inbox = mockInbox(200);
    const cursors: string[] = [];
    const withheld: string[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      const result = await runWebhookDeliveryCycle(sql, {
        signingKey,
        fetchImpl: inbox.fetchImpl,
        partOf: PARTOF,
        now: NOW,
      });
      withheld.push(...result.withheld.map((w) => w.recordId));
      cursors.push((await getSubscription(sql, sub.id, NOW))!.cursor);
      if (result.delivered === 0) break;
    }

    expect(inbox.captured.length).toBeGreaterThan(2);
    for (const push of inbox.captured) {
      expect(push.signatureOk).toBe(true);
      expect(push.body.byteLength).toBeLessThanOrEqual(1_048_576);
    }
    expect(inbox.captured.flatMap((push) => push.items.map(localOf))).toEqual([
      ...names,
      "after-oversized",
    ]);
    expect(withheld).toEqual([situationId("oversized")]);
    const reset = inbox.captured.find((page) => JSON.parse(page.body.toString()).gap);
    expect(reset?.cursor).toBe(await cursorOfObject("oversized"));
    expect(reset?.body.toString()).not.toContain("oversized");
    // Each cycle moved the cursor to the page it delivered, and no further.
    expect(cursors.slice(0, inbox.captured.length)).toEqual(inbox.captured.map((p) => p.cursor));
  }, 60_000);

  it("is never downgraded by an inbox it waits for, however long its backlog lasts", async () => {
    await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    const names = Array.from({ length: 24 }, (_, i) => `backlog-${i}`);
    for (const name of names) await insertEvent(name);

    // The inbox meters as the receiving service does: three entries a minute,
    // a fresh window admitting one page whatever its size.
    const limiter = createInMemoryRateLimiter({
      policyForTier: () => ({ inbox: 3, read: 3, walk: 3, control: 3 }),
    });
    let clock = Date.parse(NOW);
    const received: string[] = [];
    let downgraded = false;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const page = JSON.parse(Buffer.from(init!.body as Buffer).toString("utf8")) as {
        orderedItems: OutboxEntry[];
      };
      const rate = limiter.check(PEER_ID, "inbox", 1, page.orderedItems.length, clock);
      downgraded ||= rate.downgraded;
      if (!rate.ok) {
        return new Response(null, {
          status: 429,
          headers: { "retry-after": String(rate.retryAfterSec) },
        });
      }
      received.push(...page.orderedItems.map(localOf));
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const backoff = new Map<string, number>();
    let deferred = 0;
    // A cycle every five seconds, as the service runs them, for half an hour.
    for (let tick = 0; tick < 360 && received.length < names.length; tick++) {
      const result = await runWebhookDeliveryCycle(sql, {
        signingKey,
        fetchImpl,
        partOf: PARTOF,
        now: new Date(clock).toISOString(),
        limit: 2,
        backoff,
      });
      deferred += result.deferred;
      clock += 5_000;
    }
    expect(received).toEqual(names);
    expect(deferred).toBeGreaterThan(0);
    expect(downgraded).toBe(false);
  }, 120_000);

  it("pushes nothing to a subscription whose lease ran out", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await insertEvent("lapsed");
    const lapsed = mockInbox(200);
    const expired = await runWebhookDeliveryCycle(sql, {
      signingKey,
      fetchImpl: lapsed.fetchImpl,
      partOf: PARTOF,
      now: sub.expiresAt,
    });
    expect(expired).toMatchObject({ attempted: 0 });
    expect(lapsed.captured).toEqual([]);

    const live = mockInbox(200);
    const justBefore = new Date(Date.parse(sub.expiresAt) - 1000).toISOString();
    expect(
      await runWebhookDeliveryCycle(sql, {
        signingKey,
        fetchImpl: live.fetchImpl,
        partOf: PARTOF,
        now: justBefore,
      }),
    ).toMatchObject({ attempted: 1, delivered: 1 });
  });

  it("names each subscription it disabled, with the last answer its inbox gave", async () => {
    const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await insertEvent("disabling");
    const failing = mockInbox(502);
    const disabled: DisabledPush[] = [];
    for (let i = 1; i <= PUSH_FAILURE_THRESHOLD; i++) {
      const result = await runWebhookDeliveryCycle(sql, {
        signingKey,
        fetchImpl: failing.fetchImpl,
        partOf: PARTOF,
        now: NOW,
      });
      if (i < PUSH_FAILURE_THRESHOLD) expect(result).toMatchObject({ failed: 1, disabled: [] });
      disabled.push(...result.disabled);
    }
    expect(disabled).toEqual([{ subscriptionId: sub.id, peerId: PEER_ID, httpStatus: 502 }]);
    expect(await getSubscription(sql, sub.id, NOW)).toMatchObject({ status: "push_disabled" });

    // An inbox that gave no answer at all leaves the status out.
    await sql`DELETE FROM conditions.federation_subscription`;
    const silent = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
    await sql`
      UPDATE conditions.federation_subscription
         SET push_failures = ${PUSH_FAILURE_THRESHOLD - 1} WHERE id = ${silent.id}`;
    await insertEvent("disabling-silent");
    const unreachable = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const result = await runWebhookDeliveryCycle(sql, {
      signingKey,
      fetchImpl: unreachable,
      partOf: PARTOF,
      now: NOW,
    });
    expect(result.disabled).toEqual([{ subscriptionId: silent.id, peerId: PEER_ID }]);
  });
});

it("does not send a signed webhook across a narrowing of the source offer", async () => {
  const sub = await webhookSubFromNow({ priorityOnly: true, bbox: [10, 51, 11, 53] });
  await insertEvent("narrow", { lon: 10.4 });
  const { fetchImpl, captured } = mockInbox(200);
  let lookups = 0;
  const findPeer = (instanceId: string) => ({
    instanceId,
    trustTier: 1 as const,
    pinnedKeys: ["pin"],
    actorUrl: "https://peer.example.org/actor",
    offer: { sources: ++lookups === 1 ? ["nl-ndw-events"] : ["nl-rws"] },
  });
  const opts = { signingKey, fetchImpl, partOf: PARTOF, now: NOW, findPeer };
  expect((await deliverWebhook(sql, sub, opts)).status).toBe("obsolete");
  expect((await getSubscription(sql, sub.id, NOW))?.cursor).toBe(sub.cursor);
  expect(captured).toHaveLength(0);
  expect((await deliverWebhook(sql, sub, opts)).status).toBe("delivered");
  expect(JSON.parse(captured[0]!.body.toString())).toMatchObject({
    orderedItems: [],
    gap: { reason: "restricted", reset: true },
  });
  expect(captured[0]!.body.toString()).not.toContain("nl-ndw-events");
});

it("waits for acknowledgement of an empty reset page before advancing push", async () => {
  const sub = await webhookSubFromNow({ priorityOnly: false, bbox: [4, 50, 6, 54] });
  await insertEvent("held-back");
  await sql`UPDATE conditions.source_publication SET pending=true WHERE source_id='nl-ndw-events'`;
  try {
    const deliver = async (status: number) => {
      const current = (await getSubscription(sql, sub.id, NOW))!;
      const inbox = mockInbox(status);
      await deliverWebhook(sql, current, {
        signingKey,
        fetchImpl: inbox.fetchImpl,
        partOf: PARTOF,
        now: NOW,
      });
      const [sent] = inbox.captured;
      expect(sent?.signatureOk).toBe(true);
      expect(sent?.items).toEqual([]);
      expect(sent!.body.toString()).not.toContain("held-back");
      expect(JSON.parse(sent!.body.toString())).toMatchObject({ gap: { reset: true } });
      return sent!.cursor;
    };
    const attempted = await deliver(500);
    expect((await getSubscription(sql, sub.id, NOW))?.cursor).toBe(sub.cursor);
    expect(await deliver(200)).toBe(attempted);
    expect((await getSubscription(sql, sub.id, NOW))?.cursor).toBe(
      await cursorOfObject("held-back"),
    );
  } finally {
    await sql`UPDATE conditions.source_publication SET pending=false WHERE source_id='nl-ndw-events'`;
  }
});
