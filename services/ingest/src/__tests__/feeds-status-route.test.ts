import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import type { BindingMetricsReader } from "../pipeline/binding-metrics.js";
import type { SourceStatusReader } from "../pipeline/source-status.js";
import { registerFeedStatusRoute } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { heldFor } from "./helpers/credentials.js";

const app = Fastify();
const store = new FeedStatusStore();
store.recordSuccess("nl-ndw-events", "2026-07-01T00:00:00.000Z", 5, 100);

// Binding metrics are covered against a real database in binding-metrics.test.ts;
// stubbing them keeps this suite a pure registry/credentials test.
let readBindingMetrics: BindingMetricsReader = async () => new Map();
const readSourceStatus: SourceStatusReader = async () =>
  new Map([
    [
      "nl-ndw-events",
      {
        source: "nl-ndw-events",
        lastAttemptAt: "2026-09-11T10:00:00.000Z",
        lastNetworkSuccessAt: "2026-09-11T09:59:00.000Z",
        freshnessDeadline: "2026-09-11T10:14:00.000Z",
        lastPublicationAt: "2026-09-11T09:59:00.000Z",
        publicationRevision: 7,
        lastOutcome: "changed",
        activeEvents: 3,
        lastInserted: 1,
        lastUpdated: 2,
        lastDeleted: 4,
        lastRejected: 0,
        lastDurationMs: 90,
        consecutiveFailures: 0,
      },
    ],
  ]);

/** What the instance holds: Croatia's user without its password, and nothing for Ohio. */
const plan = {
  unprovided: heldFor(REPO_CATALOG.feeds, { "hr-hc.user": "some-user" }).unprovided,
  decisions: new Map(),
  bulk: [],
  onDemand: [],
  delegated: [],
  blocked: new Map(),
} as unknown as AcquisitionPlan;

beforeAll(async () => {
  registerFeedStatusRoute(
    app,
    store,
    REPO_CATALOG,
    () => readBindingMetrics(),
    readSourceStatus,
    async () => ({ generation: "graph-7", status: "ready", regions: ["DE"] }),
    undefined,
    undefined,
    {
      plan,
      now: async () => ({ revision: 1, roles: [], approvals: new Map(), purges: [] }),
    },
  );
  await app.ready();
});

afterAll(() => app.close());

describe("GET /feeds/status", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lists registered feeds with credential flags and run status", async () => {
    const res = await app.inject({ method: "GET", url: "/feeds/status" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      schemaVersion: string;
      collectedAt: string;
      graph: { generation: string; status: string; regions: string[] };
      feeds: {
        id: string;
        hasCredentials: boolean;
        missingCredentials: string[];
        lastRowCount?: number;
      }[];
    };
    expect(body.schemaVersion).toBe("2.0");
    expect(Date.parse(body.collectedAt)).not.toBeNaN();
    expect(body.graph).toEqual({ generation: "graph-7", status: "ready", regions: ["DE"] });
    const ndw = body.feeds.find((f) => f.id === "nl-ndw-events");
    expect(ndw).toBeTruthy();
    expect(ndw?.hasCredentials).toBe(true);
    expect(ndw?.lastRowCount).toBe(3);
    expect(ndw).toMatchObject({
      lastOutcome: "changed",
      activeEvents: 3,
      publicationRevision: 7,
      lastSuccessAt: "2026-09-11T09:59:00.000Z",
    });
    // A keyed feed without its credentials is listed but flagged, and names them.
    expect(body.feeds.find((f) => f.id === "us-oh-ohgo-flow")).toMatchObject({
      hasCredentials: false,
      missingCredentials: ["us-oh-ohgo.api_key"],
    });
  });

  it("names only what an account lacks", async () => {
    const res = await app.inject({ method: "GET", url: "/feeds/status" });
    const body = res.json() as { feeds: { id: string; missingCredentials: string[] }[] };
    const hcHr = body.feeds.find((f) => f.id === "hr-hc-events");
    expect(hcHr?.missingCredentials).toEqual(["hr-hc.password"]);
    expect(res.body).not.toContain("some-user");
  });

  it("names the instance it serves", async () => {
    vi.stubEnv("OPENCONDITIONS_INSTANCE_ID", "conditions.example.org");
    const named = Fastify();
    try {
      registerFeedStatusRoute(named, store, REPO_CATALOG, async () => new Map());
      const res = await named.inject({ method: "GET", url: "/feeds/status" });
      expect(res.json()).toMatchObject({ instanceId: "conditions.example.org" });
    } finally {
      await named.close();
    }
  });

  it("lists each endpoint with what stands by it, and no next request of a feed that stands still", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 8, 11, 10, minute)).toISOString();
    const main = { endpoint: "main", acceptedAt: at(0), standsUntil: at(50), nextRequestAt: at(5) };
    const decided = (state: string) => ({ state, requested: true, delegated: false });
    const listed = Fastify();
    registerFeedStatusRoute(
      listed,
      store,
      REPO_CATALOG,
      async () => new Map(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        plan: {
          ...plan,
          decisions: new Map([
            ["nl-ndw-events", decided("approved")],
            ["us-oh-ohgo-flow", decided("paused")],
          ]),
        } as unknown as AcquisitionPlan,
        now: async () => ({
          revision: 1,
          roles: [],
          approvals: new Map([["nl-ndw-events", { review: "r1", epoch: 1 }]]) as never,
          purges: [],
        }),
      },
      async () =>
        new Map([
          ["nl-ndw-events", [main]],
          ["us-oh-ohgo-flow", [main]],
        ]),
    );
    try {
      const { feeds } = (await listed.inject("/feeds/status")).json() as {
        feeds: { id: string; endpoints?: object[] }[];
      };
      const endpoints = (id: string) => feeds.find((feed) => feed.id === id)!.endpoints;
      expect(endpoints("nl-ndw-events")).toEqual([main]);
      const { nextRequestAt: _, ...still } = main;
      expect(endpoints("us-oh-ohgo-flow")).toEqual([still]);
      expect(endpoints("hr-hc-events")).toBeUndefined();
    } finally {
      await listed.close();
    }
  });

  it("tells operators alone why a poll failed", async () => {
    const token = "x".repeat(32);
    const failing = Fastify();
    registerScope(failing, token);
    const why = "Hostname cache.internal resolves to a private IP";
    const at = "2026-07-01T00:05:00.000Z";
    const memory = new FeedStatusStore();
    memory.recordError("nl-ndw-events", at, why);
    const failed = { source: "us-oh-ohgo-flow", publicationRevision: 0, consecutiveFailures: 2 };
    registerFeedStatusRoute(
      failing,
      memory,
      REPO_CATALOG,
      async () => new Map(),
      async () =>
        new Map([
          [
            "us-oh-ohgo-flow",
            { ...failed, lastOutcome: "failed" as const, lastError: why, lastErrorAt: at },
          ],
        ]),
    );
    try {
      const ask = async (headers: Record<string, string>) => {
        const res = await failing.inject({ url: "/feeds/status", headers });
        const { feeds } = res.json() as { feeds: Record<string, unknown>[] };
        return ["nl-ndw-events", "us-oh-ohgo-flow"].map((id) =>
          feeds.find((feed) => feed["id"] === id),
        );
      };
      for (const feed of await ask({})) {
        expect(feed).toMatchObject({ lastErrorAt: at });
        expect(feed).not.toHaveProperty("lastError");
      }
      for (const feed of await ask({ authorization: `Bearer ${token}` })) {
        expect(feed).toMatchObject({ lastErrorAt: at, lastError: why });
      }
    } finally {
      await failing.close();
    }
  });

  it("still lists feeds when the binding metrics query fails", async () => {
    const previous = readBindingMetrics;
    readBindingMetrics = async () => {
      throw new Error("relation does not exist");
    };
    try {
      const res = await app.inject({ method: "GET", url: "/feeds/status" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { feeds: Record<string, unknown>[] };
      expect(body.feeds.length).toBeGreaterThan(0);
      expect(body.feeds.some((f) => "binding" in f)).toBe(false);
    } finally {
      readBindingMetrics = previous;
    }
  });
});
