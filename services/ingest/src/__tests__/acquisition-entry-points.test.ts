import { SecretsKey } from "@openconditions/core/server";
import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AcquisitionRefused, permitAcquisition } from "../acquisition/permit.js";
import { nextState, planAcquisition, requiredReview } from "../acquisition/plan.js";
import { NO_STATE } from "../acquisition/stored.js";
import { loadCheckoutCatalog } from "../domains.js";
import { scheduleFeed } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { SearchBudget } from "../on-demand/budget.js";
import { wantCell } from "../on-demand/fetch-cell.js";
import { type ReadThroughQuery, readThrough } from "../on-demand/read-through.js";
import { deriveBaselines } from "../pipeline/baseline-derive.js";
import { updateFintrafficNativeBaselines } from "../pipeline/fintraffic-native.js";
import { resolveOsmMaxspeed } from "../pipeline/osm-maxspeed.js";
import { runSource } from "../pipeline/run.js";
import { startScheduler } from "../scheduler.js";
import { fakeLookup, interactive, registry } from "./helpers/on-demand.js";
import { reviewables, type Selecting, selecting } from "./helpers/selection.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/rebind.js", () => ({ rebindOnBoot: vi.fn(async () => ({ rebound: 0 })) }));
// What a job may do is its permit's business; here only which jobs run counts.
vi.mock("../authority/auxiliary.js", () => ({
  runJob: vi.fn((_deps, _job, run: (work: object) => unknown) => run({})),
}));
vi.mock("../pipeline/baseline-derive.js", () => ({
  deriveBaselines: vi.fn(async () => ({ upserted: 0 })),
}));
vi.mock("../pipeline/fintraffic-native.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../pipeline/fintraffic-native.js")>();
  return {
    updateFintrafficNativeBaselines: vi.fn(original.updateFintrafficNativeBaselines),
  };
});
vi.mock("../pipeline/osm-maxspeed.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../pipeline/osm-maxspeed.js")>();
  return { resolveOsmMaxspeed: vi.fn(original.resolveOsmMaxspeed) };
});

const INSTANCE = "test.example.org";
const NOW = "2026-10-15T00:00:00.000Z";

let catalog: Catalog;
beforeAll(async () => {
  catalog = loadCheckoutCatalog();
});
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

const feedOf = (id: string): CatalogFeed => {
  const feed = catalog.feeds.find((f) => f.id === id);
  if (!feed) throw new Error(`no feed ${id}`);
  return feed;
};

/** The plan of an instance that reviewed and selected `ids`. */
function planOf(ids: string[], over: Selecting = {}) {
  const reviewable = reviewables(catalog, INSTANCE);
  const entries = ids.map(
    (id) => `${id}@${requiredReview(undefined, reviewable.get(id)!.fingerprint)}`,
  );
  const selection = selecting(catalog, INSTANCE, { feeds: entries.join(","), ...over });
  return planAcquisition(selection, nextState(selection, NO_STATE).approvals, new Map());
}

/** Every way out of the process, each recorded: statements, requests and lookups. */
function outside() {
  const statements: string[] = [];
  const record = (strings: TemplateStringsArray | string) => {
    statements.push(String(typeof strings === "string" ? strings : strings.join("?")).trim());
    return Promise.resolve([]);
  };
  const sql = Object.assign(record, {
    unsafe: record,
    begin: (run: (tx: unknown) => unknown) => run(sql),
    json: (value: unknown) => value,
  }) as unknown as postgres.Sql;
  const fetch = vi.fn(
    async (_url: string, _init?: RequestInit) => new Response("", { status: 503 }),
  );
  const lookup = vi.fn(fakeLookup);
  return { sql, statements, fetch, lookup };
}
const silent = (out: ReturnType<typeof outside>) => {
  expect(out.statements).toEqual([]);
  expect(out.fetch).not.toHaveBeenCalled();
  expect(out.lookup).not.toHaveBeenCalled();
};

describe("an unapproved feed", () => {
  it.each(["fr-irve-charging", "jp-jma-quakes", "nz-geonet-quakes", "eumetsat-slstr-fires"])(
    "%s is refused by a poll before any statement, grant or request",
    async (id) => {
      const out = outside();
      const accessToken = vi.fn();
      await expect(
        runSource(feedOf(id), {
          authority: stubAuthority(),
          sql: out.sql,
          fetch: out.fetch as never,
          lookup: out.lookup,
          now: () => NOW,
          grants: { accessToken, invalidate: vi.fn() } as never,
        }),
      ).rejects.toThrow(AcquisitionRefused);
      silent(out);
      expect(accessToken).not.toHaveBeenCalled();
    },
  );

  it("gets no job, cell fetch or baseline refresh", async () => {
    const out = outside();
    const deps = {
      authority: stubAuthority(),
      fetch: out.fetch as never,
      lookup: out.lookup,
      now: () => new Date(NOW),
      registry,
      instanceId: INSTANCE,
      env: {},
    };
    expect(() =>
      scheduleFeed(feedOf("fr-irve-charging") as never, {
        sql: out.sql,
        statusStore: new FeedStatusStore(),
        deps: {} as never,
      }),
    ).toThrow(AcquisitionRefused);
    const cell = { id: "0.1/23/488", west: 2.3, south: 48.8, east: 2.4, north: 48.9 };
    expect(() =>
      wantCell(
        out.sql,
        feedOf("osm-charging"),
        cell,
        deps,
        new SearchBudget(),
        interactive({ id: "osm-charging" }),
      ),
    ).toThrow(AcquisitionRefused);
    await expect(
      updateFintrafficNativeBaselines(out.sql, feedOf("fi-fintraffic-flow"), {
        ...deps,
        commit: vi.fn(),
        batchCap: 1,
      }),
    ).rejects.toThrow(AcquisitionRefused);
    silent(out);
  });
});

describe("a search of Paris", () => {
  const search = (over: Partial<ReadThroughQuery> = {}): ReadThroughQuery => ({
    bbox: [2.351, 48.851, 2.352, 48.852],
    class: "feature",
    kinds: ["charging_site"],
    ...interactive({ id: "osm-charging" }),
    ...over,
  });
  const read = (feeds: readonly CatalogFeed[], out: ReturnType<typeof outside>, q = search()) =>
    readThrough(out.sql, { feeds }, q, {
      authority: stubAuthority(),
      fetch: out.fetch as never,
      lookup: out.lookup,
      now: () => new Date(NOW),
      registry,
      instanceId: INSTANCE,
      deadlineMs: 5000,
    });

  it("asks nobody while only the French register is selected, whoever searches", async () => {
    const plan = planOf(["fr-irve-charging"]);
    for (const q of [
      search(),
      search({ sources: ["osm-charging"] }),
      search({ scope: "public" }),
    ]) {
      const out = outside();
      expect(await read(plan.onDemand, out, q)).toBeUndefined();
      silent(out);
    }
    // Not even a catalogue handed over by mistake would let one through.
    const out = outside();
    expect(await read(catalog.feeds, out)).toBeUndefined();
    silent(out);
  });

  it("reads Overpass through once the operator approved it, for the operator alone", async () => {
    const plan = planOf(["fr-irve-charging", "osm-charging"]);
    const quiet = outside();
    expect(await read(plan.onDemand, quiet, search({ scope: "public" }))).toBeUndefined();
    silent(quiet);
    const out = outside();
    const coverage = await read(plan.onDemand, out);
    expect(coverage?.sources.map((s) => s.id)).toEqual(["osm-charging"]);
    expect(out.statements.some((s) => s.includes("on_demand_fetch"))).toBe(true);
  });
});

describe("the nightly jobs of the primary", () => {
  /** Runs the scheduler of `plan` over the nightly baseline hour. */
  async function overnight(plan: ReturnType<typeof planOf>) {
    // Just before 03:00 where the test runs, which is where cron reads its hours.
    vi.useFakeTimers({ now: new Date(2026, 9, 15, 2, 59, 30) });
    const out = outside();
    vi.mocked(updateFintrafficNativeBaselines).mockResolvedValue({ updated: 0 });
    const maxspeed = vi.mocked(resolveOsmMaxspeed).mockResolvedValue({ updated: 0 });
    const scheduler = startScheduler(out.sql, out.sql, new FeedStatusStore(), plan, {
      authority: stubAuthority(),
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
      readStatus: async () => new Map(),
      runSource: async () => ({ count: 0, durationMs: 0 }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      scheduler.stop();
    }
    expect(deriveBaselines).toHaveBeenCalledOnce();
    return {
      refreshed: vi.mocked(updateFintrafficNativeBaselines).mock.calls.map(([, feed]) => feed.id),
      sources: maxspeed.mock.calls[0]?.[1],
    };
  }

  it("derive baselines offline and ask no one for an instance without Finnish flow", async () => {
    expect(await overnight(planOf(["fr-irve-charging"]))).toEqual({
      refreshed: [],
      sources: undefined,
    });
  });

  it("ask Fintraffic for its approved flow feed, also when a worker polls it", async () => {
    expect((await overnight(planOf(["fi-fintraffic-flow"]))).refreshed).toEqual([
      "fi-fintraffic-flow",
    ]);
    vi.clearAllMocks();
    const delegated = planOf(["fi-fintraffic-flow"], { worker: "fi-fintraffic-flow" });
    expect(delegated.bulk).toEqual([]);
    expect((await overnight(delegated)).refreshed).toEqual(["fi-fintraffic-flow"]);
  });

  it("look speed limits up only when asked, for the approved sources", async () => {
    const plan = planOf(["fi-fintraffic-flow"], { OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: "true" });
    expect((await overnight(plan)).sources).toEqual(["fi-fintraffic-flow"]);
  });
});

it("an approval is a property of the feed object the plan hands out", async () => {
  const out = outside();
  const feed = {
    ...feedOf("fr-irve-charging"),
    endpoints: { main: { url: "https://x.invalid/", cadenceSec: 60 } },
  };
  // Approved, it goes on to ask the database for its admission.
  await runSource(permitAcquisition(feed), {
    authority: { ...stubAuthority(), store: out.sql },
    sql: out.sql,
    fetch: out.fetch as never,
    lookup: out.lookup,
    now: () => NOW,
  }).catch(() => {});
  expect(out.statements[0]).toContain("pg_advisory_xact_lock");
});
