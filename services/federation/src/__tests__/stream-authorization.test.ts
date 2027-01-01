import {
  type FederationSubscription,
  generateInstanceKey,
  getSubscription,
  InMemoryNonceStore,
  isPeerBlocked,
  readOutbox,
  reserveDelivery,
} from "@openconditions/federation";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterEach, expect, it, vi } from "vitest";
import { PeerBook } from "../peer-book.js";
import { registerSubscriptionRoutes } from "../subscription-routes.js";
import { openStreams } from "./open-streams.js";
import { signedGet } from "./signed-requests.js";

vi.mock("@openconditions/federation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/federation")>()),
  getSubscription: vi.fn(),
  isPeerBlocked: vi.fn(),
  publicationPermit: async (sql: postgres.Sql, peer: () => { offer?: { sources?: string[] } }) => ({
    offeredSources: peer()?.offer?.sources,
    valid: async () => !(await vi.mocked(isPeerBlocked)(sql, sub.peerId)),
  }),
  readCursorStanding: async () => ({ epoch: "journal", cursorAhead: false }),
  readOutbox: vi.fn(),
  reserveDelivery: vi.fn(),
}));

const start = "2026-07-01T00:00:00.000Z";
const sub: FederationSubscription = {
  id: "sub",
  peerId: "peer.example.org",
  deliveryMode: "pull",
  inboxUrl: null,
  priorityOnly: false,
  filter: { kinds: ["incident", "closure"] },
  cursor: "0.0",
  pushFailures: 0,
  revision: 1,
  status: "active",
  createdAt: start,
  updatedAt: start,
  expiresAt: "2026-07-31T00:00:00.000Z",
};
const baseUrl = "https://local.example.org";
const path = "/peer/stream?subscriptionId=sub";
type Change =
  "budget" | "unbounded" | "lease expiry" | "deletion" | "filter change" | "pin removal" | "block";

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

/** Keep the first page readable. Change authority while the next page is being fetched. */
async function stream(change: Change, resume: "poll" | "drain" = "poll") {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = Fastify();
  const key = await generateInstanceKey(start);
  const peer = {
    instanceId: sub.peerId,
    actorUrl: "https://peer.example.org/actor",
    trustTier: 1 as const,
    pinnedKeys: ["configured"],
    offer: { sources: ["nl-ndw-events"] },
  };
  const peers = new PeerBook([peer]);
  peers.discover([{ ...peer, pinnedKeys: [key.keyId] }], "local.example.org");
  let current: FederationSubscription | null =
    change === "unbounded" ? { ...sub, filter: {} } : sub;
  let now = start;
  vi.mocked(getSubscription).mockImplementation(async (_sql, _id, at) =>
    current && Date.parse(current.expiresAt) > Date.parse(at) ? current : null,
  );
  vi.mocked(isPeerBlocked).mockResolvedValue(false);
  vi.mocked(reserveDelivery).mockResolvedValue(change !== "budget");
  let seq = 0;
  vi.mocked(readOutbox).mockImplementation(async () => {
    if (++seq === 2) {
      switch (change) {
        case "lease expiry":
          now = sub.expiresAt;
          break;
        case "deletion":
          current = null;
          break;
        case "filter change":
          current = { ...sub, revision: 2, filter: { kinds: ["closure"] } };
          break;
        case "pin removal":
          peers.discover([], "local.example.org");
          break;
        case "block":
          vi.mocked(isPeerBlocked).mockResolvedValue(true);
          break;
      }
    }
    return {
      type: "OrderedCollectionPage",
      partOf: baseUrl + path,
      highWaterMark: `10.${seq}`,
      epoch: "journal",
      withheld: [],
      ...(change === "budget" ? { gap: { reason: "restricted", reset: true } as const } : {}),
      orderedItems: [
        {
          txid: "10",
          seq,
          sourceId: "nl-ndw-events",
          sourceEpoch: "00000000-0000-4000-8000-000000000000",
          version: seq,
          ordinal: 1,
          position: seq,
          operation: "delete",
          recordClass: "situation",
          recordId: `oc:situation:feed:${seq}`,
          canonicalId: null,
          kind: "incident",
          domain: "roads",
          createdAt: start,
          tombstone: true,
          reason: "withdrawn",
        },
      ],
    };
  });

  app.addHook("onRequest", async (_req, reply) => {
    const raw = reply.raw;
    const write = raw.write.bind(raw);
    raw.write = (frame: string | Uint8Array) => {
      const ok = write(frame);
      if (!String(frame).startsWith("event: record")) return ok;
      if (change === "unbounded" || seq === 2) {
        // Finish a leaking response too so the regression reports the unwanted frame.
        raw.end();
        return true;
      }
      if (resume === "drain") {
        setImmediate(() => raw.emit("drain"));
        return false;
      }
      setImmediate(() => vi.advanceTimersByTime(3000));
      return true;
    };
  });
  registerSubscriptionRoutes(app, {
    sql: {} as postgres.Sql,
    peers,
    baseUrl,
    nonceStore: new InMemoryNonceStore(),
    ...openStreams(() => now),
    now: () => now,
  });
  try {
    const headers = await signedGet(key, path, baseUrl);
    return await app.inject({ method: "GET", url: path, headers });
  } finally {
    await app.close();
  }
}

it("refuses a peer's unbounded pull ID before opening the push stream", async () => {
  const response = await stream("unbounded");
  expect(response.statusCode).toBe(422);
  expect(response.json()).toMatchObject({ code: "over-broad-filter" });
});

it.each(["lease expiry", "deletion", "filter change", "pin removal", "block"] as const)(
  "ends a bounded pull stream before releasing a page read across %s",
  async (change) => {
    const response = await stream(change);
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("id: 10.1");
    expect(response.body).not.toContain("id: 10.2");
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("checks the signing pin again when a full socket drains", async () => {
  const response = await stream("pin removal", "drain");
  expect(response.body).toContain("id: 10.1");
  expect(response.body).not.toContain("id: 10.2");
  expect(vi.mocked(readOutbox).mock.calls.map(([, q]) => q.offeredSources)).toEqual([
    ["nl-ndw-events"],
    ["nl-ndw-events"],
  ]);
});

it("ends the stream without a partial page when the delivery limit is reached", async () => {
  const response = await stream("budget");
  expect(response.body).not.toContain("event: record");
  expect(response.body).not.toContain("event: gap");
  const page = await vi.mocked(readOutbox).mock.results[0]!.value;
  const record = JSON.stringify({ cursor: "10.1", entry: page.orderedItems[0] });
  const gap = JSON.stringify({ cursor: "10.1", reason: "restricted", reset: true });
  expect(vi.mocked(reserveDelivery).mock.calls[0]?.[1]).toBe(
    Buffer.byteLength(
      `event: record\nid: 10.1\ndata: ${record}\n\nevent: gap\nid: 10.1\ndata: ${gap}\n\n`,
    ),
  );
  expect(vi.getTimerCount()).toBe(0);
});
