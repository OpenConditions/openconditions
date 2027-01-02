import type { CatalogFeed } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { ImporterRunner } from "../importers/runner.js";
import { createRoleState, type RunDeps } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { testFeed } from "./helpers/catalog.js";

/**
 * A poll whose feed was paused, denied or moved ends where it stands, whatever
 * it waits for, and leaves nothing of itself behind.
 */

/** How long a wait nobody ends would last here. */
const FOREVER_MS = 8_000;

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 120_000);
afterAll(() => db?.close());
beforeEach(() => db.sql`TRUNCATE conditions.source, conditions.source_poll_attempt CASCADE`);

/** Waits for `signal` alone, as a child and a resolver do. */
const until = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    const late = setTimeout(() => reject(new Error("nobody ended the wait")), FOREVER_MS);
    const end = () => {
      clearTimeout(late);
      reject(signal?.reason);
    };
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end, { once: true });
  });

/** Decodes nothing but `records`, and with `hangs` waits in every decode of that mode. */
function readers(
  family: string,
  {
    hangs,
    reached,
    situations = [],
  }: { hangs?: string; reached: () => void; situations?: object[] },
): ImporterRunner {
  const slot = { slot: family, modes: ["full", "reference"], decoders: ["datex2-sites"] };
  return {
    artifact: async () => ({ family, digest: "sha256:test", slots: [slot] }),
    async run(_: unknown, { invoke, bodies, signal }: Parameters<ImporterRunner["run"]>[1]) {
      for (const body of bodies) if (!Buffer.isBuffer(body)) for await (const _ of body);
      if ("mode" in invoke && invoke.mode === hangs) {
        reached();
        await until(signal);
      }
      return {
        done: { type: "done", facts: {}, skips: {}, inspection: { complete: true } },
        records: {
          situations,
          features: [],
          offers: [],
          observations: [],
          revisions: [],
          items: [],
        },
        artifacts: new Map(),
      };
    },
  } as never;
}

const geojson = (over: Partial<CatalogFeed> = {}) =>
  testFeed({
    id: "ends-events",
    domain: "roads",
    format: "geojson",
    endpoints: { main: { url: "https://ends.example/events.json", cadenceSec: 300 } },
    ...over,
  });
const twoPages = { urls: ["https://ends.example/1", "https://ends.example/2"], cadenceSec: 300 };

type Case = { feed: CatalogFeed; deps: (reached: () => void) => Partial<RunDeps> };
const waits: Record<string, Case> = {
  "its decode": {
    feed: geojson(),
    deps: (reached) => ({ importers: readers("roads/geojson", { hangs: "full", reached }) }),
  },
  "the decode of its table": {
    feed: testFeed({
      id: "ends-flow",
      domain: "roads",
      format: "datex2-measured",
      endpoints: {
        main: { url: "https://ends.example/flow.xml", cadenceSec: 300 },
        sites: {
          url: "https://ends.example/sites.xml",
          cadenceSec: 3600,
          decoder: "datex2-sites",
        },
      },
    }),
    deps: (reached) => ({
      importers: readers("roads/datex2-measured", { hangs: "reference", reached }),
    }),
  },
  "the publisher's next minute": {
    feed: geojson({ endpoints: { main: twoPages }, requestLimits: { perMinute: 1 } }),
    deps: (reached) => ({
      importers: readers("roads/geojson", { reached }),
      fetch: async () => {
        reached();
        return new Response("{}");
      },
    }),
  },
  "its map matching": {
    feed: geojson(),
    deps: (reached) => ({
      importers: readers("roads/geojson", {
        reached,
        situations: [
          {
            id: "a",
            provenance: { sourceFormat: "geojson" },
            location: { openlr: "CwRbWyNG9RpsCQCb/jsbtAT/6/+jK1lE" },
          },
        ],
      }),
      openlrClient: {
        resolve(_, signal) {
          reached();
          return until(signal);
        },
      },
    }),
  },
};

it.each(Object.entries(waits))(
  "ends with its feed while it waits for %s",
  async (_, wait) => {
    const { sql } = db;
    await syncSources(sql, [wait.feed]);
    const retired = new AbortController();
    const roles = createRoleState();
    let arrived = () => {};
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const poll = runSource(wait.feed, {
      sql,
      now: () => new Date().toISOString(),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async () => new Response("{}"),
      roles,
      retired: retired.signal,
      ...wait.deps(arrived),
    });
    await reached;
    // What follows the step that was reached is the wait.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const since = performance.now();
    retired.abort(new Error("the feed was paused"));
    expect(await poll).toMatchObject({ superseded: true });
    expect(performance.now() - since).toBeLessThan(2_000);
    expect(roles).toEqual(createRoleState());
    expect(await sql`SELECT outcome, error FROM conditions.source_poll_attempt`).toEqual([
      { outcome: "superseded", error: "the feed was paused" },
    ]);
    expect(await sql`SELECT 1 FROM conditions.source_status`).toHaveLength(0);
  },
  12_000,
);
