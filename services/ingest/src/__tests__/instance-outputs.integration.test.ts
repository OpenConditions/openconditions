import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { createAdminServer } from "../admin/server.js";
import { StalePreview } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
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
          ends: [expect.stringContaining("free-flow speeds stay as last derived")],
          peers: [{ audience: "peer.example.org", gains: [], loses: ["volumes", "overlays"] }],
        },
      },
    ]);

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
