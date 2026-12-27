import { request as httpRequest } from "node:http";
import type { ManagedScheduler } from "@openconditions/core/server";
import type { FederationSubscription, OutboxPage } from "@openconditions/federation";
import { InMemoryNonceStore } from "@openconditions/federation";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerBook } from "../peer-book.js";

const createdSchedulers: ManagedScheduler[] = [];
const mockReadCursorStanding = vi.fn();
const mockReadOutbox = vi.fn();
const mockGetSubscription = vi.fn();
const mockIsPeerBlocked = vi.fn();
const mockAuthenticatePeerRequest = vi.fn();

vi.mock("@openconditions/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openconditions/core/server")>();
  return {
    ...actual,
    createManagedScheduler: () => {
      const scheduler = actual.createManagedScheduler();
      createdSchedulers.push(scheduler);
      return scheduler;
    },
  };
});

vi.mock("@openconditions/federation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openconditions/federation")>();
  return {
    ...actual,
    authenticatePeerRequest: (...args: unknown[]) => mockAuthenticatePeerRequest(...args),
    isPeerBlocked: (...args: unknown[]) => mockIsPeerBlocked(...args),
    getSubscription: (...args: unknown[]) => mockGetSubscription(...args),
    readCursorStanding: (...args: unknown[]) => mockReadCursorStanding(...args),
    readOutbox: (...args: unknown[]) => mockReadOutbox(...args),
  };
});

import { registerSubscriptionRoutes } from "../subscription-routes.js";

const SUBSCRIPTION: FederationSubscription = {
  id: "sub-1",
  peerId: "peer-a",
  deliveryMode: "sse",
  inboxUrl: null,
  priorityOnly: false,
  filter: { bbox: [4, 50, 6, 54] },
  cursor: "0.0",
  pushFailures: 0,
  revision: 1,
  status: "active",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  expiresAt: "2026-07-31T00:00:00.000Z",
};

function emptyPage(highWaterMark = "0.0"): OutboxPage & { withheld: Map<string, number> } {
  return {
    type: "OrderedCollectionPage",
    partOf: "https://me.example.org/peer/stream",
    highWaterMark,
    epoch: "00000000-0000-4000-8000-000000000000",
    orderedItems: [],
    withheld: new Map(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function buildApp() {
  const app = Fastify({ logger: false });
  registerSubscriptionRoutes(app, {
    sql: {} as postgres.Sql,
    peers: new PeerBook([
      {
        instanceId: "peer-a",
        actorUrl: "https://peer-a.example/actor",
        trustTier: 0,
        pinnedKeys: ["test-key"],
      },
    ]),
    baseUrl: "https://me.example.org",
    nonceStore: new InMemoryNonceStore(),
    now: () => "2026-07-13T00:00:00.000Z",
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  return { app, port };
}

describe("GET /peer/stream disconnect lifecycle", () => {
  afterEach(() => {
    for (const scheduler of createdSchedulers.splice(0)) {
      scheduler.close();
    }
    vi.clearAllMocks();
  });

  it("closes streamScheduler and schedules no timers if the client disconnects during the initial poll", async () => {
    mockAuthenticatePeerRequest.mockResolvedValue({
      ok: true,
      peerId: "peer-a",
      keyId: "test-key",
    });
    mockIsPeerBlocked.mockResolvedValue(false);
    mockGetSubscription.mockResolvedValue(SUBSCRIPTION);
    mockReadCursorStanding.mockResolvedValue({
      epoch: "00000000-0000-4000-8000-000000000000",
      cursorAhead: false,
    });

    const outboxStarted = deferred<void>();
    const outboxResult = deferred<OutboxPage & { withheld: Map<string, number> }>();
    mockReadOutbox.mockImplementation(() => {
      outboxStarted.resolve();
      return outboxResult.promise;
    });

    const { app, port } = await buildApp();
    try {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/peer/stream?subscriptionId=sub-1",
        method: "GET",
      });
      req.on("error", () => {
        // Expected ECONNRESET when the client intentionally destroys the socket mid-stream.
      });

      const headersReceived = deferred<void>();
      req.on("response", (res) => {
        res.on("error", () => {});
        res.once("data", () => headersReceived.resolve());
      });
      req.end();

      // Wait until the server has written the initial journal frame and is awaiting readOutbox.
      await Promise.all([headersReceived.promise, outboxStarted.promise]);

      expect(createdSchedulers).toHaveLength(1);
      const streamScheduler = createdSchedulers[0]!;
      const everySpy = vi.spyOn(streamScheduler, "every");
      expect(streamScheduler.isClosed).toBe(false);

      const closedOnServer = new Promise<void>((resolve) => {
        if (streamScheduler.signal.aborted) {
          resolve();
          return;
        }
        streamScheduler.signal.addEventListener("abort", () => resolve(), { once: true });
      });

      // Disconnect while the initial poll is still awaiting the database.
      req.destroy();
      await closedOnServer;
      expect(streamScheduler.isClosed).toBe(true);

      // Now let the initial DB read resolve; the route must bail without starting timers.
      outboxResult.resolve({
        ...emptyPage("10.1"),
        orderedItems: [
          {
            seq: 1,
            txid: "10",
            operation: "delete",
            recordClass: "situation",
            recordId: "oc:situation:test:s1",
            canonicalId: null,
            kind: "incident",
            domain: "roads",
            createdAt: "2026-07-13T00:00:00Z",
            tombstone: true,
            reason: "withdrawn",
          },
        ],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(streamScheduler.isClosed).toBe(true);
      expect(everySpy).not.toHaveBeenCalled();
      expect(mockReadOutbox).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("closes streamScheduler cleanly when the client disconnects after timers have started", async () => {
    mockAuthenticatePeerRequest.mockResolvedValue({
      ok: true,
      peerId: "peer-a",
      keyId: "test-key",
    });
    mockIsPeerBlocked.mockResolvedValue(false);
    mockGetSubscription.mockResolvedValue(SUBSCRIPTION);
    mockReadCursorStanding.mockResolvedValue({
      epoch: "00000000-0000-4000-8000-000000000000",
      cursorAhead: false,
    });
    mockReadOutbox.mockResolvedValue(emptyPage("10.1"));

    const { app, port } = await buildApp();
    try {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/peer/stream?subscriptionId=sub-1",
        method: "GET",
      });
      req.on("error", () => {});

      const firstChunk = deferred<void>();
      req.on("response", (res) => {
        res.on("error", () => {});
        res.once("data", () => firstChunk.resolve());
      });
      req.end();

      await firstChunk.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(createdSchedulers).toHaveLength(1);
      const streamScheduler = createdSchedulers[0]!;
      expect(streamScheduler.isClosed).toBe(false);

      const closedOnServer = new Promise<void>((resolve) => {
        streamScheduler.signal.addEventListener("abort", () => resolve(), { once: true });
      });

      req.destroy();
      await closedOnServer;
      expect(streamScheduler.isClosed).toBe(true);
    } finally {
      await app.close();
    }
  });
});
