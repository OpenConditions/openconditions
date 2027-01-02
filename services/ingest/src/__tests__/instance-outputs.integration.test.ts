import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PublisherContext, readCurrentPage, requestGrants } from "@openconditions/federation";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify from "fastify";
import { parquetReadObjects } from "hyparquet";
import type postgres from "postgres";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { createAdminServer } from "../admin/server.js";
import { registerApiRoutes } from "../api/routes.js";
import { removeUnselected, startSelectionCleanup } from "../capacity/selection-cleanup.js";
import { StalePreview } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { previewLines } from "../ops/instance-text.js";
import { buildDailyArchive } from "../pipeline/archive-build.js";
import { admitWork, testAuthority } from "./helpers/authority.js";
import { standsFor } from "./helpers/endpoint-account.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import {
  IRVE,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  WHO,
} from "./helpers/instance.js";
import { servedBy } from "./helpers/releases.js";

/** Counters beside the road: points only, as their format is. */
const TMS = "fi-fintraffic-flow";
const FI = readFileSync(new URL("../../../../feeds/roads/fi.jsonc", import.meta.url), "utf8");

let t: TestInstance;
afterEach(() => t?.close());

const instance = () =>
  testInstance({
    image: testRelease(1, {
      files: { "feeds/roads/fi.jsonc": FI },
      readers: readers({
        sensors: {
          family: "roads/sensors",
          code: Buffer.from("sensors 1"),
          slots: servedBy("roads/fintraffic-tms"),
        },
      }),
    }),
  });
const preview = (options: object) => t.operations.preview({ feeds: { [TMS]: { options } } });
const approval = async () => (await readApprovals(t.sql)).get(TMS);
const grant = (selection: object) => t.sql`
  INSERT INTO conditions.federation_grant
    (audience, source_id, selection, selection_hash, since_version, rights_digest, epoch, issued_at,
         expires_at)
  VALUES ('peer.example.org', ${TMS}, ${t.sql.json(selection as never)}, 'h', 0, 'r',
          gen_random_uuid(), now(), now() + interval '7 days')`;

describe("selecting what is kept of a feed", () => {
  it("is previewed with what it takes away, what it ends and what peers get or lose", async () => {
    t = await instance();
    await t.approve(TMS);
    await grant({
      source: TMS,
      coverage: { observation: "current", situation: "events" },
      properties: ["traffic.speed", "traffic.volume"],
    });
    const narrower = await preview({ outputs: ["speeds"] });
    expect(narrower.blockers).toEqual([]);
    expect(narrower.feeds).toMatchObject([
      {
        id: TMS,
        actions: ["select"],
        outputs: {
          kept: ["speeds"],
          adds: [],
          removes: ["volumes", "overlays", "history"],
          ends: [
            expect.stringContaining("derived free-flow speeds"),
            expect.stringContaining("unknown"),
          ],
          peers: [{ audience: "peer.example.org", gains: [], loses: ["volumes", "overlays"] }],
        },
      },
    ]);

    // No interval moves, and its preview says all the same until when what is kept stands.
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === TMS)!;
    expect(narrower.feeds[0]!.coverage).toBeUndefined();
    const start = new Date(Date.now() - 60_000);
    await standsFor(t.sql, feed, start, { readings: 1800, records: 7200 });
    const { interval, coverage } = (await preview({ outputs: ["speeds"] })).feeds[0]!;
    expect(interval).toBeUndefined();
    const until = new Date(start.getTime() + 7_200_000).toISOString();
    expect(coverage).toContainEqual(expect.objectContaining({ part: "records", until }));

    const before = await approval();
    await t.apply({ feeds: { [TMS]: { options: { outputs: ["speeds"] } } } });
    // Work admitted with the wider selection commits nothing any more.
    expect(await approval()).toMatchObject({
      review: before?.review,
      epoch: before?.epoch,
      generation: (before?.generation ?? 0) + 1,
    });
    await t.hold("primary");
    const { plan } = await readRoleView(t.ctx, "primary");
    expect(plan.bulk.map(({ id, outputs }) => [id, outputs])).toEqual([[TMS, ["speeds"]]]);

    const wider = await preview({});
    expect(wider.feeds[0]?.outputs).toMatchObject({
      adds: ["volumes", "overlays", "history"],
      removes: [],
      peers: [{ gains: ["volumes", "overlays"], loses: [] }],
    });
  }, 60_000);

  it("is refused where the format has no such part, or a part is nothing by itself", async () => {
    t = await instance();
    await t.approve(TMS);
    const refused = async (outputs: string[]) => (await preview({ outputs })).blockers[0]?.message;
    expect(await refused(["channels"])).toContain("it offers speeds, volumes, overlays, history");
    expect(await refused(["history"])).toContain("nothing without its speeds");
    expect(await refused([])).toContain("nothing of it is selected");
  }, 60_000);

  it("survives an export and an import", async () => {
    t = await instance();
    await t.approve(TMS);
    await t.apply({
      feeds: { [TMS]: { options: { outputs: ["speeds", "history"], uses: ["display"] } } },
      capacity: { databaseBytes: 2e11, area: [24, 60, 26, 61] },
    });
    const file = await t.operations.export();
    expect(file.feeds[TMS]?.options).toEqual({ outputs: ["history", "speeds"], uses: ["display"] });
    expect(file.capacity).toEqual({ databaseBytes: 2e11, area: [24, 60, 26, 61] });
    await t.apply({ feeds: { [TMS]: { options: {} } }, capacity: { area: null } });
    expect((await t.operations.export()).capacity).toEqual({ databaseBytes: 2e11 });
    await t.apply(await t.operations.changeOf(file));
    expect(await t.operations.export()).toEqual({
      ...file,
      feeds: { [TMS]: { ...file.feeds[TMS] } },
    });
  }, 60_000);
});

describe("removing previously selected outputs", () => {
  const registry = productionRegistry();
  const now = () => new Date().toISOString();
  const deps = { registry, instanceId: "test.example.org", now };
  const current = async () => (await readRoleView(t.ctx, "primary")).plan;
  const select = (options: object) => t.apply({ feeds: { [TMS]: { options } } });
  const narrow = { outputs: ["volumes"] };
  const count = async (table: string) => {
    const [row] = await t.sql`SELECT count(*)::int AS n FROM conditions.${t.sql(table)}`;
    return row!.n;
  };
  const seed = async (n: number) => {
    t = await instance();
    await t.approve(TMS);
    const at = now();
    await writeSiteReadings(
      t.sql,
      TMS,
      Array.from({ length: n }, (_, i) => ({
        site: `site${i}`,
        speed: 73,
        at,
        geometry: { type: "Point", coordinates: [24, 61] },
      })),
      at,
    );
    expect(await count("observation_latest")).toBe(n);
    expect(await count("observation")).toBe(n);
  };

  it("resumes after the raw setting changes between batches of a removal", async () => {
    await seed(1001);
    await select(narrow);
    const first = await current();
    // Make the next real decision immediately after the first batch commits.
    let changed = false;
    const racing = new Proxy(t.sql, {
      get(sql, key) {
        if (key !== "begin") return Reflect.get(sql, key);
        return async (run: (tx: postgres.TransactionSql) => Promise<unknown>) => {
          const result = await sql.begin(run);
          if (!changed) {
            changed = true;
            await select({ ...narrow, keepRaw: false });
          }
          return result;
        };
      },
    });
    expect(await removeUnselected(racing, first, deps)).toBe("superseded");
    expect(await count("observation_latest")).toBe(1);
    expect(await count("observation")).toBe(1);
    const next = await current();
    expect(next.approvals.get(TMS)?.execution).not.toBe(first.approvals.get(TMS)?.execution);
    await startSelectionCleanup(t.sql, next, deps).done;
    expect(await count("observation_latest")).toBe(0);
    expect(await count("observation")).toBe(0);
  }, 120_000);

  it("does not mistake zero removed latest readings for no lost history", async () => {
    await seed(1);
    const historyOnly = { outputs: ["speeds", "volumes", "overlays"] };
    const lines = previewLines(await preview(historyOnly)).join("\n");
    expect(lines).toContain("0 latest readings");
    expect(lines).toContain("raw samples, summaries and derived products removed is unknown");
    await select(historyOnly);
    await select({});
    await startSelectionCleanup(t.sql, await current(), deps).done;
    expect(await count("observation_latest")).toBe(1);
    expect(await count("observation")).toBe(0);
  }, 60_000);

  it("resumes after reapproval, interruption and widening, once only", async () => {
    await seed(1);
    await select(narrow);
    const first = await current();
    await t.apply({ feeds: { [TMS]: null } });
    expect(await removeUnselected(t.sql, first, deps)).toBe("superseded");
    expect(await removeUnselected(t.sql, await current(), deps)).toBe("superseded");
    expect(await count("observation_latest")).toBe(1);
    // Restoring the same execution does not authorize the old worker.
    await t.approve(TMS);
    await select(narrow);
    const restored = await current();
    expect(restored.approvals.get(TMS)?.execution).toBe(first.approvals.get(TMS)?.execution);
    expect(restored.approvals.get(TMS)?.epoch).not.toBe(first.approvals.get(TMS)?.epoch);
    expect(await removeUnselected(t.sql, first, deps)).toBe("superseded");
    await select({});
    const wider = await current();
    const stopped = AbortSignal.abort();
    expect(await removeUnselected(t.sql, wider, { ...deps, signal: stopped })).toBe("superseded");
    expect(await count("observation_latest")).toBe(1);
    await startSelectionCleanup(t.sql, wider, deps).done;
    expect(await count("observation_latest")).toBe(0);
    expect(await count("observation")).toBe(0);
    const at = now();
    await writeSiteReadings(
      t.sql,
      TMS,
      [
        {
          site: "new",
          speed: 52,
          at,
          geometry: { type: "Point", coordinates: [24, 61] },
        },
      ],
      at,
    );
    await startSelectionCleanup(t.sql, await current(), deps).done;
    expect(await count("observation_latest")).toBe(1);
    expect(await count("observation")).toBe(1);
  }, 120_000);

  it("keeps a pending removal out of the API, new archives, grants and widened polls", async () => {
    await seed(1);
    const app = Fastify();
    registerApiRoutes(app, t.sql, { registry, now: () => new Date() });
    const latest = async () =>
      (await app.inject({ method: "GET", url: `/observations/latest?source=${TMS}` })).json()
        .records;
    const outputDir = await mkdtemp(join(tmpdir(), "oc-narrowing-"));
    onTestFinished(() => rm(outputDir, { recursive: true, force: true }));
    const archive = async (days: number) => {
      const result = await buildDailyArchive(t.sql, {
        outputDir,
        keepNights: 3,
        now: () => new Date(Date.now() + days * 86_400_000),
      });
      return result!.observation.path;
    };
    const archived = async (file: string) => {
      const bytes = await readFile(file);
      return parquetReadObjects({
        file: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      });
    };
    const peer = "peer.example.org";
    const ctx: PublisherContext = {
      sql: t.sql,
      key: t.ctx.secretsKey,
      origin: deps.instanceId,
      now,
      offerTo: () => ({}),
    };
    try {
      const answer = await requestGrants(ctx, peer, [
        { source: TMS, coverage: { observation: "current" }, properties: ["traffic.speed"] },
      ]);
      const first = answer.results[0]!;
      if (!("granted" in first)) throw new Error(JSON.stringify(first));
      const { grant, generation, epoch } = first.granted;
      const read = () =>
        readCurrentPage(ctx, peer, {
          type: "CurrentRequest",
          protocol: answer.protocol,
          origin: ctx.origin,
          audience: peer,
          grant,
          generation,
          epoch,
          walk: crypto.randomUUID(),
          page: 1,
        });
      const peerItems = async () => {
        const response = await read();
        if (!response.ok) throw new Error(JSON.stringify(response.refusal));
        return response.value.page.intervals.flatMap(({ items }) => items);
      };
      expect(await latest()).toHaveLength(1);
      const earlier = await archive(0);
      expect(await archived(earlier)).toHaveLength(1);
      expect(await peerItems()).toHaveLength(1);
      await select(narrow);
      // A second narrowing also removes volumes but cannot restore the earlier speeds.
      await select({ outputs: ["speeds", "history", "overlays"] });
      await select({});
      const wider = await current();
      expect(await latest()).toEqual([]);
      expect(await archived(await archive(1))).toEqual([]);
      expect(await read()).toMatchObject({ ok: false, refusal: { status: "pending" } });
      const authority = await testAuthority(t.sql);
      const admit = () =>
        admitWork(authority, { feed: wider.bulk[0]!, purpose: "poll", at: now() });
      expect(await admit()).toMatchObject({ refused: { reason: "busy" } });
      await startSelectionCleanup(t.sql, wider, deps).done;
      expect(await count("observation_latest")).toBe(0);
      expect(await peerItems()).toEqual([]);
      expect(await latest()).toEqual([]);
      expect(await archived(await archive(2))).toEqual([]);
      expect(await archived(earlier)).toHaveLength(1);
      expect(await admit()).toHaveProperty("permit");
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe("a feed that serves nothing it is collected for", () => {
  const routing = { feeds: { [TMS]: { options: { uses: ["routing" as const] } } } };

  it("is approved and not asked, and the preview says why", async () => {
    t = await instance();
    await t.approve(TMS);
    const shown = await t.operations.preview(routing);
    expect(shown.feeds).toMatchObject([
      { id: TMS, state: "unused", unused: expect.stringContaining("measures at points") },
    ]);
    expect((await t.apply(routing)).outcome).toBe("committed");
    expect(await approval()).toMatchObject({ review: expect.any(String), blocked: "unused" });
    await t.hold("primary");
    expect((await readRoleView(t.ctx, "primary")).plan.bulk).toEqual([]);
    const { feeds } = await t.operations.status();
    expect(feeds).toMatchObject([{ id: TMS, blocked: "unused" }]);

    // A process at work would try its reader first; this one is gone.
    await t.release("primary");
    await t.apply({ feeds: { [TMS]: { options: {} } } });
    expect(await approval()).toMatchObject({ blocked: null });
  }, 60_000);

  it("is not asked because a peer was granted it, and every look at it says what would", async () => {
    t = await instance();
    await t.approve(TMS);
    await t.apply(routing);
    await grant({ source: TMS, coverage: { feature: "current" } });
    // The same image started again, or the same choice made again, weighs it anew.
    await settleInstance(t.ctx);
    expect(await approval()).toMatchObject({ blocked: "unused" });
    expect((await readRoleView(t.ctx, "primary")).plan.bulk).toEqual([]);
    const { feeds } = await t.operations.status();
    expect(feeds).toMatchObject([
      {
        id: TMS,
        blocked: "unused",
        unused: expect.stringMatching(/measures at points.*starts no collection/),
      },
    ]);
    const shown = await t.operations.preview({
      feeds: { [TMS]: { ...routing.feeds[TMS], cadence: { main: 900 } } },
    });
    expect(shown.feeds).toMatchObject([
      { id: TMS, unused: expect.stringMatching(/was granted of it brings nothing new/) },
    ]);
    // Collected for this instance's own use, the peer gets its part of that.
    await t.apply({ feeds: { [TMS]: { options: { uses: ["display"] } } } });
    expect(await approval()).toMatchObject({ blocked: null });
  }, 60_000);
});

describe("what a selection takes to run", () => {
  it("can change between previews without invalidating consent to the same risks", async () => {
    t = await instance();
    const change = { feeds: { [TMS]: {} } };
    const shown = await t.operations.preview(change);
    expect(shown.capacity).toMatchObject({
      feeds: [
        {
          id: TMS,
          polls: 0,
          requestsPerDay: { basis: "declared" },
          databaseWritesPerDay: { low: 0, basis: "unknown" },
          acquires: { what: "source", coverage: ["FI"] },
        },
      ],
      warnings: [{ code: "no_limit", limit: "databaseBytes", message: expect.any(String) }],
    });
    // The instance grows between two looks, and the decision is still the same one.
    await t.sql`CREATE TABLE conditions.growth AS SELECT repeat('x', 100) AS x
      FROM generate_series(1, 20000)`;
    const again = await t.operations.preview(change);
    expect(again.capacity?.databaseBytes).toBeGreaterThan(shown.capacity?.databaseBytes ?? 0);
    expect(again.digest).toBe(shown.digest);
  }, 60_000);

  it("that nobody can tell is taken on by its operator, on the record, or not at all", async () => {
    t = await instance();
    const change = { feeds: { [TMS]: {} } };
    const shown = await t.operations.preview(change);
    expect(shown.blockers).toEqual([]);
    expect(shown.capacity?.uncertain).toEqual([expect.stringContaining(TMS)]);
    const refused = await t.apply(change, { cost: "none" });
    expect(refused).toMatchObject({
      outcome: "refused",
      result: { blockers: [{ code: "uncertain_cost", message: expect.stringContaining(TMS) }] },
    });
    expect((await t.apply(change)).result).toMatchObject({
      uncertainCost: shown.capacity?.uncertain,
    });
    // It was decided then: standing still and going on, or another interval, asks for no more.
    await t.apply({ feeds: { [TMS]: { paused: true } } }, { cost: "none" });
    for (const feed of [{ paused: false }, { cadence: { main: 900 } }]) {
      const again = await t.apply({ feeds: { [TMS]: feed } }, { cost: "none" });
      expect(again.outcome).toBe("committed");
    }
  }, 60_000);

  it("is taken on as well where it may pass a declared limit", async () => {
    t = await instance();
    await t.approve(TMS);
    // What the feed's polls downloaded here: between one and a hundred bytes each.
    await t.sql`
      INSERT INTO conditions.source_poll_attempt (source, attempted_at, finished_at, outcome,
        network_validated, published, received_bytes, wal_bytes, requests)
      SELECT ${TMS}, now(), now(), 'changed', true, true, bytes, 1, 1
        FROM unnest(ARRAY[1, 100]) AS bytes`;
    const faster = { feeds: { [TMS]: {} }, capacity: { downloadPerDay: 1000 } };
    await t.apply({ feeds: { [TMS]: { cadence: { main: 86_400 } } } });
    const change = { ...faster, feeds: { [TMS]: { cadence: { main: null } } } };
    const shown = await t.operations.preview(change);
    expect(shown.capacity?.uncertain).toEqual([
      expect.stringMatching(/^downloads in a day may come to \d+ of 1000 bytes$/),
    ]);
    await t.sql`UPDATE conditions.source_poll_attempt SET received_bytes = 500 WHERE received_bytes = 100`;
    const now = await t.operations.preview(change);
    expect(now.capacity?.uncertain).not.toEqual(shown.capacity?.uncertain);
    expect(now.revision).toBe(shown.revision);
    await expect(
      t.operations.apply({ ...WHO, change, expected: shown, uncertainCost: true }),
    ).rejects.toThrow(StalePreview);
    expect(
      (await t.operations.apply({ ...WHO, change, expected: now, uncertainCost: true })).result,
    ).toMatchObject({ uncertainCost: now.capacity?.uncertain });
  }, 60_000);

  it("lets a host approve a bounded trial but never treats consent as qualification", async () => {
    t = await instance();
    const token = "test-admin-".padEnd(40, "t");
    const app = createAdminServer({
      operations: t.operations,
      instanceId: t.ctx.instanceId,
      token,
      limits: { requests: 20, guesses: 10 },
    });
    const headers = {
      authorization: `Bearer ${token}`,
      "openconditions-instance": t.ctx.instanceId,
    };
    const post = async (path: string, payload: object) => {
      const result = await app.inject({
        method: "POST",
        url: `/admin/v1/${path}`,
        headers,
        payload,
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json();
    };
    try {
      const change = {
        feeds: { [TMS]: {} },
        capacity: { databaseBytes: 2e11, maintenanceBytes: 4e9 },
      };
      const { revision, digest, capacity } = await post("preview", { change });
      expect(capacity.feeds[0].qualification).toBe("required");
      expect(capacity.headroom.maintenanceBytes).toBe(4e9);
      const decision = await post("apply", {
        change,
        expected: { revision, digest },
        uncertainCost: true,
        actor: "test",
        reason: "approved trial",
      });
      expect(decision.outcome).toBe("committed");
      const costs = await app.inject({ method: "GET", url: "/admin/v1/costs", headers });
      expect(costs.json().capacity.feeds[0].qualification).toBe("required");
      expect(await t.sql`SELECT 1 FROM conditions.storage_qualification`).toHaveLength(0);
    } finally {
      await app.close();
    }
  }, 60000);

  it("checks a wider selection even if neither selection is measured, including on resume", async () => {
    t = await instance();
    await t.approve(TMS);
    await t.apply({ feeds: { [TMS]: { options: { outputs: ["speeds"] } } } });
    const wider = { options: { outputs: ["speeds", "history"] } };
    const change = { feeds: { [TMS]: wider } };
    expect((await t.operations.preview(change)).capacity?.uncertain).toEqual([
      expect.stringContaining(TMS),
    ]);
    expect((await t.apply(change, { cost: "none" })).outcome).toBe("refused");
    await t.apply({ feeds: { [TMS]: { paused: true } } });
    expect(
      (await t.apply({ feeds: { [TMS]: { ...wider, paused: true } } }, { cost: "none" })).outcome,
    ).toBe("refused");
    const resume = { feeds: { [TMS]: { ...wider, paused: false } } };
    expect((await t.apply(resume, { cost: "none" })).outcome).toBe("refused");
    await t.apply({ capacity: { databaseBytes: 1_000_000 } });
    expect(await t.apply(resume)).toMatchObject({
      outcome: "refused",
      result: { blockers: [{ code: "over_capacity" }] },
    });
    expect((await t.apply({ feeds: { [TMS]: null } })).outcome).toBe("committed");
  }, 60000);

  it("refuses another feed where the database is at its declared size, and lets any go", async () => {
    t = await instance();
    await t.approve(IRVE);
    await t.apply({ capacity: { databaseBytes: 1_000_000 } });
    const refused = await t.apply({ feeds: { [TMS]: {} } });
    expect(refused).toMatchObject({
      outcome: "refused",
      result: { blockers: [{ code: "over_capacity", remedy: expect.stringContaining("room") }] },
    });
    expect((await t.apply({ feeds: { [IRVE]: null } })).outcome).toBe("committed");
    await t.apply({ capacity: { databaseBytes: null } });
    expect((await t.apply({ feeds: { [TMS]: {} } })).outcome).toBe("committed");
  }, 60_000);

  it("starts from a preset that only writes choices down", async () => {
    t = await instance();
    await t.approve(TMS, IRVE);
    const file = await t.operations.preset("regional", [24, 60, 26, 61]);
    expect(file.feeds[TMS]?.options).toEqual({
      outputs: ["speeds", "overlays", "history"],
      keepRaw: false,
    });
    expect(file.feeds[IRVE]?.options).toEqual({ keepRaw: false });
    expect(file.capacity).toEqual({ area: [24, 60, 26, 61] });
    const change = await t.operations.changeOf(file);
    expect((await t.operations.preview(change)).feeds.map(({ id }) => id)).toEqual([TMS, IRVE]);
    await t.apply(change);
    const national = await t.operations.preset("national");
    expect(national.feeds[IRVE]).not.toHaveProperty("options");
    expect(national.feeds[TMS]?.options).not.toHaveProperty("keepRaw");
    expect(national.capacity).toEqual(file.capacity);
  }, 60_000);
});
