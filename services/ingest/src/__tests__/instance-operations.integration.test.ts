import { readFileSync } from "node:fs";
import { withPolledValidity } from "@openconditions/core";
import { productionRegistry } from "@openconditions/model-registry";
import { lockInstanceRevision } from "@openconditions/storage";
import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { previewSchema } from "../admin/contract.js";
import { createPreflightResponder } from "../instance/adoption.js";
import { InvalidChange, retaining } from "../instance/configuration.js";
import { InstanceOperations, StalePreview } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { previewLines } from "../ops/instance-text.js";
import { askedAt, standsFor } from "./helpers/endpoint-account.js";
import {
  CATALOGUE,
  GEONET,
  geonetReader,
  IRVE,
  irveReader,
  MINETUR,
  ownDefinition,
  PARKREG,
  readerOwnedCheckpoint,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  WHO,
} from "./helpers/instance.js";
import { servedBy } from "./helpers/releases.js";

let t: TestInstance;
afterEach(async () => {
  await t?.close();
});

const revision = async () => (await t.operations.status()).revision;
const approvalOf = async (id: string) => (await readApprovals(t.sql)).get(id);
/** Everything a preview could have changed, as one comparable text. */
const everything = async () => {
  const tables = await t.sql<{ name: string }[]>`
    SELECT tablename AS name FROM pg_tables WHERE schemaname = 'conditions' ORDER BY 1`;
  const rows = [];
  for (const { name } of tables) {
    const [row] = await t.sql`
      SELECT md5(COALESCE(string_agg(r::text, '' ORDER BY r::text), '')) AS hash
        FROM ${t.sql(`conditions.${name}`)} r`;
    rows.push([name, row?.["hash"]]);
  }
  return JSON.stringify(rows);
};
const blockersOf = (decision: { result: unknown }) =>
  (decision.result as { blockers?: { code: string; message: string; remedy: string }[] })
    .blockers ?? [];

describe("a first start", () => {
  it("installs the image's release, approves no feed, and does nothing the next time", async () => {
    t = await testInstance();
    const status = await t.operations.status();
    expect(status.release).toMatchObject({ sequence: 1, origin: "image", pinned: false });
    expect(status).toMatchObject({ revision: 1, feeds: [] });
    expect(status.decisions[0]).toMatchObject({ actor: "image:1", reason: "first installation" });
    expect(await readApprovals(t.sql)).toEqual(new Map());
    const view = await readRoleView(t.ctx, "primary");
    expect([view.plan.bulk, view.plan.onDemand, view.report]).toEqual([[], [], {}]);
    await settleInstance(t.ctx);
    expect(await revision()).toBe(1);
  });

  it("leaves a worker that comes first without work, not without a process", async () => {
    t = await testInstance({ settled: false });
    const { plan, report } = await readRoleView(t.ctx, "heavy");
    expect(plan.bulk).toEqual([]);
    expect(report.halted).toContain("no importer release is installed yet");
  });
});

describe("a change", () => {
  it("is shown in full without writing anything, then applied exactly as shown, once", async () => {
    t = await testInstance();
    const before = await everything();
    const change = { feeds: { [IRVE]: {}, [GEONET]: { role: "heavy" as const } } };
    const preview = await t.operations.preview(change);
    expect(await everything()).toBe(before);
    expect(preview).toMatchObject({ revision: 1, blockers: [], restricts: [] });
    expect(preview.feeds.map(({ id, actions, role }) => [id, actions, role])).toEqual([
      [IRVE, ["approve"], "primary"],
      [GEONET, ["approve"], "heavy"],
    ]);
    const [irve] = preview.feeds;
    expect(irve?.description).toMatchObject({
      terms: { licence: "etalab-2.0" },
      destinations: ["proxy.transport.data.gouv.fr", "www.data.gouv.fr"],
    });

    expect(preview.capacity?.uncertain).toEqual([expect.stringContaining(GEONET)]);
    const request = { ...WHO, change, expected: preview, uncertainCost: true as const };
    const decision = await t.operations.apply(request);
    expect(decision).toMatchObject({ outcome: "committed", baseRevision: 1, revision: 2, ...WHO });
    expect(decision.result).toMatchObject({ uncertainCost: preview.capacity?.uncertain });
    expect(await approvalOf(GEONET)).toMatchObject({ delegated: true, generation: 1 });
    // Whoever lost the answer asks again, or asks what became of it: nothing happens twice.
    expect(await t.operations.apply(request)).toEqual(decision);
    expect(await t.operations.decision(preview.digest)).toEqual(decision);
    expect(await revision()).toBe(2);
    expect(await t.operations.decision("0".repeat(64))).toBeUndefined();
  });

  it("made against a state another one replaced is refused, also where that state is back", async () => {
    t = await testInstance();
    const mine = { feeds: { [IRVE]: {} } };
    const theirs = { feeds: { [MINETUR]: {} } };
    const [a, b] = [await t.operations.preview(mine), await t.operations.preview(theirs)];
    await t.operations.apply({ ...WHO, change: theirs, expected: b });
    await expect(t.operations.apply({ ...WHO, change: mine, expected: a })).rejects.toThrow(
      StalePreview,
    );
    // A to B to A: everything looks as it did when it was previewed, and it is not.
    await t.apply({ feeds: { [MINETUR]: null } });
    await expect(t.operations.apply({ ...WHO, change: mine, expected: a })).rejects.toThrow(
      "the instance is at revision 3, not 1",
    );
    expect(await approvalOf(IRVE)).toBeUndefined();
  });

  it("is held to what was previewed, not to what the caller says it was", async () => {
    t = await testInstance();
    const preview = await t.operations.preview({ feeds: { [IRVE]: {} } });
    const more = { feeds: { [IRVE]: {}, [MINETUR]: {} } };
    await expect(t.operations.apply({ ...WHO, change: more, expected: preview })).rejects.toThrow(
      "comes to something else",
    );
    const sneaky = { feeds: { [IRVE]: { url: "https://elsewhere.example" } } } as never;
    await expect(t.operations.preview(sneaky)).rejects.toThrow(InvalidChange);
    expect(await revision()).toBe(1);
  });

  it("names a feed that is none, and credentials by name alone", async () => {
    t = await testInstance();
    const { blockers } = await t.operations.preview({ feeds: { "fr-irve-chargin": {} } });
    expect(blockers).toMatchObject([{ code: "unknown_feed", feed: "fr-irve-chargin" }]);
  });

  it("only sets a feed's settings without approving it again", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    const change = { feeds: { [IRVE]: { cadence: { status: 900 }, approve: false as const } } };
    const preview = await t.operations.preview(change);
    expect(preview.feeds).toMatchObject([{ id: IRVE, actions: ["wait"] }]);
    await t.operations.apply({ ...WHO, change, expected: preview });
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
  });
});

describe("settings", () => {
  it("move an interval without touching how the feed is read, and show the gap it leaves", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const was = await approvalOf(IRVE);
    const preview = await t.operations.preview({
      feeds: { [IRVE]: { cadence: { status: 7200 } } },
    });
    expect(preview.feeds).toMatchObject([
      { id: IRVE, actions: ["reschedule"], interval: { was: 600, now: 7200, gapSec: 3600 } },
    ]);
    await t.apply({ feeds: { [IRVE]: { cadence: { status: 900 } } } });
    const now = await approvalOf(IRVE);
    expect(now).toMatchObject({
      epoch: was!.epoch,
      review: was!.review,
      generation: was!.generation,
      execution: was!.execution,
    });
    expect(now?.schedule).toContain("status=900");
    await t.apply({ feeds: { [IRVE]: { cadence: { status: null } } } });
    expect((await approvalOf(IRVE))?.schedule).toBe(was?.schedule);
  });

  it("compares the old reading deadline with the new request interval without changing approval", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const { sql } = t;
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === IRVE)!;
    const preview = (status: number) =>
      t.operations.preview({ feeds: { [IRVE]: { cadence: { status } } } });
    const empty = await preview(3600);
    // Nobody asked for it yet, so there is nothing that could lapse.
    expect(empty.feeds[0]!.coverage).toBeUndefined();
    const start = new Date(Date.now() - 3_000);
    const until = new Date(start.getTime() + 1800_000).toISOString();
    await standsFor(sql, feed, start, { readings: 1800, records: -86_400 });
    await askedAt(sql, feed, { status: start });
    const current = async () => {
      const runner = {
        execute: async (query: string, params?: unknown[]) => sql.unsafe(query, params as never),
      };
      const [reading] = await withPolledValidity(runner as never, productionRegistry(), [
        {
          property: "charging.evse_status",
          provenance: { origin: "feed", accessMode: "bulk", sourceId: IRVE },
        },
      ]);
      return (reading as { validUntil?: string }).validUntil;
    };
    expect(await current()).toBe(until);
    for (const seconds of [900, 1800, 3600, 7200]) {
      const checked = await preview(seconds);
      const coverage = previewSchema.parse(checked).feeds[0]!.coverage!;
      const reading = coverage.find(({ part }) => part === "readings")!;
      expect(reading.until).toBe(until);
      expect(reading.requestFrom).toBe(
        new Date(start.getTime() + (seconds - 10) * 1000).toISOString(),
      );
      expect(reading.endpoint).toBe("status");
      expect(reading.gapSec).toBe(seconds > 1800 ? seconds - 1810 : undefined);
      expect(coverage).toContainEqual(expect.objectContaining({ part: "records", expired: true }));
      expect(previewLines(checked).join("\n")).toContain(until);
      if (seconds === 3600) expect(checked.digest).toBe(empty.digest);
    }
    await standsFor(sql, feed, new Date(start.getTime() - 3600_000), { readings: 1800 });
    await askedAt(sql, feed, { status: new Date(start.getTime() - 3600_000) });
    const delayed = await preview(3600);
    expect(delayed.digest).toBe(empty.digest);
    expect(delayed.feeds[0]!.coverage).toContainEqual(
      expect.objectContaining({ part: "readings", expired: true }),
    );
    expect(
      await sql`SELECT 1 FROM conditions.source_poll_attempt WHERE source=${IRVE}`,
    ).toHaveLength(0);
    expect(await current()).toBe(new Date(Date.parse(until) - 3600_000).toISOString());
  }, 60_000);

  it("names what another process would wait for, and until when", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const { sql } = t;
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === IRVE)!;
    const asked = new Date(Date.now() - 11 * 60_000);
    const earlier = new Date(Date.now() - 2 * 3600_000);
    await askedAt(sql, feed, { main: asked, status: asked, tariffs: earlier });
    const preview = previewSchema.parse(
      await t.operations.preview({ feeds: { [IRVE]: { role: "heavy" } } }),
    );
    // Status may be asked already, and the prices were last asked more than an hour ago.
    // The register is needed back before the states lapse, which stand for 40 minutes: half
    // of that after it was asked last. A tick may come ten seconds early.
    const from = new Date(asked.getTime() + 1190_000).toISOString();
    expect(preview.feeds[0]!.waits).toEqual([{ endpoint: "main", requestFrom: from }]);
    expect(previewLines(preview as never).join("\n")).toContain(
      `main, which the heavy process may ask for from ${from} unless it still has it`,
    );
    const stays = await t.operations.preview({ feeds: { [IRVE]: { cadence: { status: 900 } } } });
    expect(stays.feeds[0]!.waits).toBeUndefined();
    // The answers stay behind, so the register is asked for again soon, not in a day.
    const records = (p: typeof stays) =>
      p.feeds[0]!.coverage!.find(({ part }) => part === "records");
    expect(records(preview as never)).toMatchObject({ endpoint: "main", requestFrom: from });
    expect(Date.parse(records(stays)!.requestFrom!)).toBeGreaterThan(Date.now() + 20 * 3600_000);
  }, 60_000);

  it("shows until when the records of a feed stand that is to stand still", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const { sql } = t;
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === IRVE)!;
    const start = new Date(Date.now() - 60_000);
    await standsFor(sql, feed, start, { readings: 1800, offers: 7200, records: 7200 });
    await askedAt(sql, feed, { main: start, status: start, tariffs: start });
    const until = new Date(start.getTime() + 7_200_000).toISOString();
    const shown = async (change: Parameters<typeof t.operations.preview>[0]) => {
      const preview = await t.operations.preview(change);
      return { ...preview.feeds[0]!, lines: previewLines(preview).join("\n") };
    };
    // One that stands still is asked for nothing, and what is stored of it lapses.
    const pause = await shown({ feeds: { [IRVE]: { paused: true } } });
    expect(pause).toMatchObject({ actions: ["pause"] });
    const records = pause.coverage!.find(({ part }) => part === "records");
    expect(records).toEqual({ part: "records", endpoint: "main", until, expired: false });
    expect(pause.lines).toContain(`valid until ${until}`);
    expect(pause.lines).not.toContain("earliest request");
  }, 60_000);

  it("shows a scheduled catch-up before the next full live list", async () => {
    const path = "feeds/charging/de.jsonc";
    const catalogue = parseJsonc(
      readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8"),
      [],
      { allowTrailingComma: true },
    );
    const id = "de-bw-mobidata-charging";
    t = await testInstance({
      image: testRelease(3, {
        files: {
          [path]: JSON.stringify({
            ...catalogue,
            feeds: catalogue.feeds.filter((f: { operator: string }) => f.operator === "mobidata"),
          }),
        },
        readers: readers({
          ocpi: {
            family: "charging/ocpi",
            code: Buffer.from("ocpi 1"),
            slots: servedBy("charging/ocpi"),
          },
        }),
      }),
    });
    await t.approve(id);
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find((f) => f.id === id)!;
    const start = new Date(Date.now() - 10_000);
    await standsFor(t.sql, feed, start, { readings: 1800, offers: 172_800, records: 172_800 });
    await askedAt(t.sql, feed, { status: start, changes: start });
    const check = async () =>
      (
        await t.operations.preview({ feeds: { [id]: { cadence: { changes: 600 } } } })
      ).feeds[0]!.coverage!.find((p) => p.part === "readings")!;
    expect((await check()).requestFrom).toBe(new Date(start.getTime() + 590_000).toISOString());
    expect((await check()).gapSec).toBeUndefined();
  }, 60_000);

  it("never ask a publisher for more than the catalogue does", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const refused = async (feed: object) =>
      (await t.operations.preview({ feeds: { [IRVE]: feed } })).blockers;
    expect(await refused({ cadence: { status: 60 } })).toMatchObject([
      { code: "setting", message: expect.stringContaining("every 600 s at most, not every 60 s") },
    ]);
    expect(await refused({ cadence: { prices: 900 } })).toMatchObject([{ code: "setting" }]);
    expect(await refused({ cadence: { status: 901 } })).toMatchObject([{ code: "setting" }]);
    expect(await refused({ cadence: { status: 660 } })).toEqual([]);
  });

  it("that a feed was not qualified with ask for its qualification", async () => {
    t = await testInstance();
    const { blockers } = await t.operations.preview({
      feeds: { [PARKREG]: { cadence: { main: 86_700 } } },
    });
    expect(blockers).toMatchObject([
      { code: "requalify", message: expect.stringContaining("requires qualification") },
    ]);
  });

  it("pause a feed at once, void its work, and let it go on under the same approval", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const paused = await t.operations.pause([IRVE], WHO);
    expect(paused.outcome).toBe("committed");
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: "paused", generation: 2 });
    expect((await readRoleView(t.ctx, "primary")).plan.bulk).toEqual([]);
    await t.operations.resumeFeeds(
      [{ id: IRVE, version: (await t.operations.feed(IRVE))!.version }],
      WHO,
    );
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: null, epoch: 0, generation: 2 });
    await expect(t.operations.pause([MINETUR], WHO)).rejects.toThrow("not selected");
  });

  it("say in the status when a use of data was last taken back, and not when one is given", async () => {
    t = await testInstance();
    const taken = async () => (await t.operations.status()).restricted;
    const before = await taken();
    await t.approve(IRVE);
    expect(await taken()).toBe(before);
    const { revision: denied } = await t.operations.deny({
      ...WHO,
      ids: [IRVE],
      uses: ["display"],
    });
    expect(await taken()).toBe(denied);
  });

  it("let a feed go on only as it was seen, and stop it whatever was decided meanwhile", async () => {
    t = await testInstance();
    await t.approve(IRVE, GEONET);
    const seen = async (id: string) =>
      (await t.operations.feeds()).find((feed) => feed.id === id)!.version;
    await t.operations.pause([IRVE], WHO);
    const version = await seen(IRVE);
    // Somebody lets it go on and stops it again, for a reason the first one never saw.
    await t.operations.resumeFeeds([{ id: IRVE, version }], WHO);
    await t.operations.pause([IRVE], { ...WHO, reason: "it reports nonsense" });
    await expect(t.operations.resumeFeeds([{ id: IRVE, version }], WHO)).rejects.toThrow(
      StalePreview,
    );
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: "paused" });
    // What was decided about another feed is no reason to refuse.
    const now = await seen(IRVE);
    await t.operations.pause([GEONET], WHO);
    await t.operations.resumeFeeds([{ id: IRVE, version: now }], WHO);
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: null });

    const decisions = await Promise.all([
      t.operations.pause([IRVE], WHO),
      t.operations.deny({ ...WHO, ids: [GEONET], uses: ["display"] }),
      t.operations.repair(WHO),
    ]);
    expect(decisions[0]).toMatchObject({ outcome: "committed" });
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: "paused" });
  });

  it("say exactly what is stored otherwise, also where nothing follows from it", async () => {
    t = await testInstance();
    // Selected and not approved: nothing of it runs, and nothing stops when it goes.
    await t.apply({ feeds: { [IRVE]: { approve: false } } });
    expect(await approvalOf(IRVE)).toBeUndefined();
    const away = await t.operations.preview({ feeds: { [IRVE]: null } });
    expect([away.feeds, away.restricts, away.blockers]).toEqual([[], [], []]);
    expect(away).toMatchObject({
      unchanged: false,
      differences: [{ part: "feed", feed: IRVE, setting: "selected", was: true, now: false }],
    });
    await t.apply({ feeds: { [IRVE]: null } });
    expect((await t.operations.status()).feeds).toEqual([]);

    await t.apply({ capacity: { databaseBytes: 2e11, downloadPerDay: 5e9 } });
    const limit = await t.operations.preview({ capacity: { databaseBytes: 3.33e11 } });
    expect(limit).toMatchObject({ unchanged: false, feeds: [] });
    expect(limit.differences).toEqual([
      { part: "limit", setting: "databaseBytes", was: 2e11, now: 3.33e11 },
    ]);
  });

  it("says what a file takes out, and keeps all of it when the material kept is covered", async () => {
    t = await testInstance();
    await t.apply({
      feeds: { [IRVE]: { role: "heavy", options: { keepRaw: false } }, [GEONET]: {} },
      capacity: { databaseBytes: 2e11, area: [8, 49, 9, 50] },
      release: { pinned: true },
    });
    await t.operations.deny({ ...WHO, ids: [GEONET], uses: ["display"] });
    await t.apply({ feeds: { [GEONET]: { approve: false } } });
    const file = {
      format: "openconditions-configuration/1" as const,
      release: { pinned: false },
      feeds: { [GEONET]: {}, [MINETUR]: { paused: true, cadence: { main: 3600 } } },
      capacity: { databaseBytes: 9e9 },
    };
    const change = await t.operations.changeOf(file);
    const { differences, feeds } = await t.operations.preview(change);
    expect(differences).toEqual([
      { part: "release", setting: "pinned", was: true, now: false },
      { part: "limit", setting: "area", was: [8, 49, 9, 50] },
      { part: "limit", setting: "databaseBytes", was: 2e11, now: 9e9 },
      { part: "feed", feed: MINETUR, setting: "selected", was: false, now: true },
      { part: "feed", feed: MINETUR, setting: "cadence.main", now: 3600 },
      { part: "feed", feed: MINETUR, setting: "paused", now: true },
      { part: "feed", feed: IRVE, setting: "selected", was: true, now: false },
      { part: "feed", feed: IRVE, setting: "options.keepRaw", was: false },
      { part: "feed", feed: IRVE, setting: "role", was: "heavy" },
    ]);
    expect(feeds.find(({ id }) => id === GEONET)).toMatchObject({
      actions: ["wait"],
      held: { uses: ["display"], reason: "operator" },
    });

    // Saying that the evidence covers what is kept of one feed adds that, and takes nothing away.
    const covered = await t.operations.preview(retaining(change, [GEONET]));
    expect(covered.differences).toEqual(differences);
    expect(covered.feeds.find(({ id }) => id === GEONET)).toMatchObject({ actions: ["approve"] });
    expect(covered.feeds.length).toBe(feeds.length);
    expect(() => retaining(change, [IRVE])).toThrow(/the change does not approve it/);
    expect(() => retaining({}, [GEONET])).toThrow(InvalidChange);
  });

  it("show a definition of one's own as a whole when it comes or goes, and else what changes of it", async () => {
    t = await testInstance();
    const own = (name: string) =>
      ownDefinition("feeds/fuel/es.jsonc", { operator: "mirror", name });
    const id = "es-mirror-fuel";
    const first = await t.operations.preview({ local: { [id]: own("A mirror") } });
    expect(first.differences).toEqual([
      { part: "definition", feed: id, now: own("A mirror").definition },
    ]);
    await t.apply({ local: { [id]: own("A mirror") } });
    const renamed = await t.operations.preview({ local: { [id]: own("Another") } });
    expect(renamed.differences).toEqual([
      { part: "definition", feed: id, setting: "name", was: "A mirror", now: "Another" },
    ]);
    const file = { format: "openconditions-configuration/1" as const, feeds: {} };
    const gone = await t.operations.preview(await t.operations.changeOf(file));
    expect(gone.differences).toEqual([
      { part: "definition", feed: id, was: own("A mirror").definition },
    ]);
  });

  it("is said to change nothing where that is so, and then records nothing", async () => {
    t = await testInstance();
    const change = {
      feeds: {
        [IRVE]: {
          cadence: { status: 900 },
          options: { uses: ["display" as const], keepRaw: false as const },
        },
      },
      capacity: { databaseBytes: 2e11 },
    };
    expect(await t.operations.preview(change)).toMatchObject({ unchanged: false });
    await t.apply(change);
    const at = await revision();
    const again = await t.operations.preview(change);
    expect(again).toMatchObject({ unchanged: true, differences: [], feeds: [] });
    expect(await t.apply(change)).toMatchObject({
      outcome: "committed",
      result: { unchanged: true },
    });
    expect(await revision()).toBe(at);
  });

  it("is looked up by the name its caller gave it", async () => {
    t = await testInstance();
    const request = "a-page-of-its-own-1";
    await t.operations.repair({ ...WHO, request });
    expect(await t.operations.requested(request)).toMatchObject({ action: "repair", request });
    expect(await t.operations.requested("another-page-0001")).toBeUndefined();
    await t.approve(IRVE);
    const denied = { ...WHO, request: "a-page-of-its-own-2", ids: [IRVE] };
    await t.operations.deny({ ...denied, uses: ["display"] });
    expect(await t.operations.requested(denied.request)).toMatchObject({
      action: "deny",
      result: { denied: [IRVE] },
    });
  });
});

describe("the status", () => {
  it("tells whether a feed is taken up apart from whether it is asked just now", async () => {
    t = await testInstance();
    await t.apply({ feeds: { [IRVE]: {}, [GEONET]: { role: "heavy" }, [MINETUR]: {} } });
    await t.operations.pause([MINETUR], WHO);
    const adoption = async () =>
      Object.fromEntries((await t.operations.status()).feeds.map((feed) => [feed.id, feed]));
    const primary = (report: object, behind = 0) => t.sql`
      UPDATE conditions.ingest_role_lease SET report = ${t.sql.json(report as never)},
        adopted_revision = (SELECT revision - ${behind} FROM conditions.instance_state)
       WHERE role = 'primary'`;
    // Nobody runs: no feed is taken up, and that is no standstill an operator asked for.
    expect(await adoption()).toMatchObject({
      [IRVE]: { adoption: "absent" },
      [GEONET]: { adoption: "absent" },
      [MINETUR]: { adoption: "none" },
    });
    await t.hold("primary");
    await primary({});
    const between = await adoption();
    // Between two polls nothing is under way, and it is taken up all the same.
    expect(between[IRVE]).toMatchObject({ adoption: "taken_up" });
    expect(between[IRVE]).not.toHaveProperty("running");
    expect(between[GEONET]).toMatchObject({ role: "heavy", adoption: "absent" });
    await primary({}, 1);
    expect((await adoption())[IRVE]).toMatchObject({ adoption: "behind" });
    await primary({ problems: { [IRVE]: { code: "importer", message: "it does not run" } } });
    expect((await adoption())[IRVE]).toMatchObject({ adoption: "refused" });
    await primary({ halted: "no importer can run on this host" });
    expect((await adoption())[IRVE]).toMatchObject({ adoption: "refused" });
  });
});

describe("a publisher's release", () => {
  const withdrawal = (digest: string) => ({
    digest,
    reason: "reads prices wrong",
    at: "2027-01-01T00:00:00Z",
  });
  const irveFile = "feeds/charging/fr.jsonc";
  const slower = {
    [irveFile]: CATALOGUE[irveFile]!.replace('"cadenceSec": 600', '"cadenceSec": 900'),
  };

  it("voids every preview once one of its publisher's releases is taken back", async () => {
    t = await testInstance();
    const [two, three] = [testRelease(2, { files: slower }), testRelease(3)];
    const first = await t.publisher.publish(two);
    const second = await t.publisher.publish(three, { previous: first });
    await t.operations.import(second, WHO);
    // What is merely new on offer leaves previews be.
    expect(await revision()).toBe(1);
    const change = { feeds: { [IRVE]: {} } };
    const expected = await t.operations.preview(change);
    const notice = await t.publisher.publish(undefined, {
      previous: second,
      withdraw: [withdrawal(two.digest)],
    });
    expect(await t.operations.import(notice, WHO)).toMatchObject({
      withdrawn: [two.digest],
      blocked: [],
    });
    expect(await revision()).toBe(2);
    await expect(t.operations.apply({ ...WHO, change, expected })).rejects.toThrow(StalePreview);
    expect((await t.operations.status()).decisions[0]).toMatchObject({
      action: "withdraw",
      outcome: "restricted",
      review: { noLongerOffered: [2] },
    });
    // The same word again is no news.
    await t.operations.import(notice, WHO);
    expect(await revision()).toBe(2);
  });

  it("keeps the newest word of two that come in at once, whichever is written last", async () => {
    t = await testInstance();
    const older = await t.publisher.publish(testRelease(2, { files: slower }));
    const newer = await t.publisher.publish(testRelease(3), { previous: older });
    const imports: Promise<unknown>[] = [];
    await t.sql.begin(async (tx) => {
      await lockInstanceRevision(tx);
      // Both are verified against what is known now, and wait for the lock in this order.
      for (const bundle of [newer, older]) {
        imports.push(t.operations.import(bundle, WHO));
        await vi.waitFor(async () => {
          const [waiting] = await t.sql<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting?.n).toBe(imports.length);
        }, 10_000);
      }
    });
    await Promise.all(imports);
    const { trust } = await t.operations.status();
    expect(trust?.offered.map(({ sequence }) => sequence)).toEqual([3, 2]);
  });

  it("is staged by an import, and installs nothing", async () => {
    t = await testInstance();
    const release = testRelease(2, { files: slower });
    const intake = await t.operations.import(await t.publisher.publish(release), WHO);
    expect(intake).toMatchObject({
      publisher: "Test importers",
      release: { sequence: 2, digest: release.digest },
      withdrawn: [],
    });
    expect(await t.operations.status()).toMatchObject({
      revision: 1,
      release: { sequence: 1 },
      staged: { sequence: 2, publisher: "Test importers" },
      trust: { current: true },
    });
  });

  it("with data alone needs no approval of code, and moves only the feeds it changes", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const before = [await approvalOf(IRVE), await approvalOf(MINETUR)];
    const release = testRelease(2, { files: slower });
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = { release: { digest: release.digest } };
    const preview = await t.operations.preview(change);
    expect(preview.release).toMatchObject({ kind: "data", code: [], families: [] });
    expect(preview.feeds).toMatchObject([{ id: IRVE, actions: ["reschedule"] }]);
    await t.apply(change);
    const after = [await approvalOf(IRVE), await approvalOf(MINETUR)];
    expect(after[0]).toMatchObject({ generation: before[0]!.generation });
    expect(after[1]).toEqual(before[1]);
  });

  it("with code is refused until its publisher and every digest are approved", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const minetur = await approvalOf(MINETUR);
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = { release: { digest: release.digest } };
    const preview = await t.operations.preview(change);
    expect(preview.release).toMatchObject({
      kind: "code",
      families: ["charging/irve"],
      code: [{ family: "charging/irve" }],
    });
    expect(preview.feeds).toMatchObject([{ id: IRVE, actions: ["replace"] }]);
    const digests = preview.release!.code.map(({ digest }) => digest);
    for (const code of [
      undefined,
      { publisher: "Somebody else", digests },
      { publisher: "Test importers", digests: ["0".repeat(64)] },
    ]) {
      const refused = await t.operations.apply({
        ...WHO,
        change,
        expected: preview,
        ...(code ? { code } : {}),
      });
      expect(refused.outcome).toBe("refused");
      expect(blockersOf(refused)).toMatchObject([{ code: "code_approval" }]);
    }
    expect((await t.operations.status()).release?.sequence).toBe(1);

    const done = await t.apply(change);
    expect(done).toMatchObject({ outcome: "committed", action: "update" });
    // Only what reads IRVE changed: the other feed's work goes on under what it was admitted with.
    expect(await approvalOf(IRVE)).toMatchObject({ generation: 2 });
    expect(await approvalOf(MINETUR)).toEqual(minetur);
  });

  it("with both is one decision, and says so", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const moved = CATALOGUE[irveFile]!.replace("?include_origin=1", "?include_origin=1&v=2");
    const release = testRelease(2, {
      readers: readers({ irve: irveReader("irve 2") }),
      files: { [irveFile]: moved },
    });
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = { release: { digest: release.digest }, feeds: { [IRVE]: {} } };
    const preview = await t.operations.preview(change);
    expect(preview.release?.kind).toBe("both");
    // Another request is another scope: the old approval ends, and the new one is given with it.
    expect(preview.feeds[0]?.changes?.map(({ field }) => field)).toEqual(["resources.status.from"]);
    await t.apply(change);
    expect(await approvalOf(IRVE)).toMatchObject({ epoch: 1, review: expect.any(String) });
    // Without naming the feed, the same update would have left it waiting for a review.
  });

  it("that says another thing than was signed is refused whole", async () => {
    t = await testInstance();
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    const bundle = await t.publisher.publish(release);
    const swapped = new Map(bundle.content);
    const digest = [...swapped].find(([, data]) => data.equals(Buffer.from("irve 2")))![0];
    swapped.set(digest, Buffer.from("irve 3"));
    await expect(t.operations.import({ ...bundle, content: swapped }, WHO)).rejects.toThrow(
      "importers/charging-irve.mjs is not the bytes",
    );
    swapped.delete(digest);
    await expect(t.operations.import({ ...bundle, content: swapped }, WHO)).rejects.toThrow(
      "the bundle lacks importers/charging-irve.mjs",
    );
    const other = testRelease(2, { readers: readers({ irve: irveReader("irve 4") }) });
    const forged = new Map([...bundle.targets, ["releases/2.json", other.bytes] as const]);
    await expect(t.operations.import({ ...bundle, targets: forged }, WHO)).rejects.toThrow(
      "the manifest of release 2 is not the bytes",
    );
    expect((await t.operations.status()).staged).toBeUndefined();
  });

  it("is no update once it is older, and comes back only as a deliberate downgrade", async () => {
    t = await testInstance();
    const [two, three] = [testRelease(2, { files: slower }), testRelease(3)];
    const first = await t.publisher.publish(two);
    const second = await t.publisher.publish(three, { previous: first });
    await t.operations.import(second, WHO);
    await t.apply({ release: { digest: three.digest } });
    // The older bundle proves nothing new, but what it holds is still on offer: it is taken in.
    await t.operations.import(first, WHO);
    const change = { release: { digest: two.digest } };
    expect((await t.operations.preview(change)).blockers).toMatchObject([
      { code: "older_release" },
    ]);
    expect((await t.apply(change)).outcome).toBe("refused");
    const back = { release: { digest: two.digest, downgrade: true as const } };
    expect(await t.apply(back)).toMatchObject({ outcome: "committed", action: "rollback" });

    // Without a current word of the publisher nobody can tell whether it still stands by it.
    await t.apply({ release: { digest: three.digest } });
    await t.sql`UPDATE conditions.importer_trust SET expires_at = now() - interval '1 day'
                 WHERE name = 'timestamp'`;
    expect((await t.operations.preview(back)).blockers).toMatchObject([{ code: "trust_expired" }]);
  });

  it("whose importer is withdrawn stops its consumers at once, and nothing else", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    const bundle = await t.publisher.publish(release);
    await t.operations.import(bundle, WHO);
    await t.apply({ release: { digest: release.digest } });
    const irve = release.manifest.artifacts.find((a) => a.family === "charging/irve")!;
    const notice = await t.publisher.publish(undefined, {
      previous: bundle,
      withdraw: [withdrawal(irve.digest)],
    });
    // The publisher's word alone is enough: no release comes with it.
    const word = { ...notice, content: new Map() };
    expect(await t.operations.import(word, WHO)).toMatchObject({
      withdrawn: [irve.digest],
      blocked: [IRVE],
    });
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: "withdrawn" });
    expect(await approvalOf(MINETUR)).toMatchObject({ blocked: null });
    expect((await readRoleView(t.ctx, "primary")).plan.bulk.map(({ id }) => id)).toEqual([MINETUR]);
    expect((await t.operations.status()).decisions[0]).toMatchObject({
      actor: "publisher:Test importers",
      action: "withdraw",
      outcome: "restricted",
    });
    // Neither an edit, nor the very release again, brings it back.
    await t.operations.resumeFeeds(
      [{ id: IRVE, version: (await t.operations.feed(IRVE))!.version }],
      WHO,
    );
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: "withdrawn" });
    const forward = testRelease(3, { readers: readers({ irve: irveReader("irve 3") }) });
    await t.operations.import(await t.publisher.publish(forward, { previous: notice }), WHO);
    await t.apply({ release: { digest: forward.digest } });
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: null });
    const back = await t.operations.rollback();
    expect((await t.operations.preview(back)).blockers.map(({ code }) => code)).toContain(
      "withdrawn",
    );
  });

  it("of which a file is withdrawn stops what rests on it, its importers too where that is all", async () => {
    const shared = "feeds/credentials.jsonc";
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const release = testRelease(2, { files: { ...slower, [shared]: '{ "credentials": {} }' } });
    const bundle = await t.publisher.publish(release);
    await t.operations.import(bundle, WHO);
    await t.apply({ release: { digest: release.digest } });
    const digestOf = (path: string) =>
      release.manifest.files.find((file) => file.path === path)?.digest as string;
    const refused = new Set<string>();
    vi.spyOn(t.ctx.importers, "refuse").mockImplementation((digests) => {
      for (const digest of digests) refused.add(digest);
    });

    const one = await t.publisher.publish(undefined, {
      previous: bundle,
      withdraw: [withdrawal(digestOf(irveFile))],
    });
    expect(await t.operations.import(one, WHO)).toMatchObject({ blocked: [IRVE] });
    expect((await readRoleView(t.ctx, "primary")).plan.bulk.map(({ id }) => id)).toEqual([MINETUR]);
    expect(refused).toEqual(new Set([digestOf(irveFile)]));
    // A release that has the same file is not installed either.
    const same = testRelease(3, { files: slower });
    const third = await t.publisher.publish(same, { previous: one });
    await t.operations.import(third, WHO);
    const { blockers } = await t.operations.preview({ release: { digest: same.digest } });
    expect(blockers).toMatchObject([{ code: "withdrawn" }]);

    const all = await t.publisher.publish(undefined, {
      previous: third,
      withdraw: [withdrawal(digestOf(shared))],
    });
    expect(await t.operations.import(all, WHO)).toMatchObject({ blocked: [MINETUR] });
    expect((await readRoleView(t.ctx, "primary")).plan.bulk).toEqual([]);
    expect(refused).toContain(release.digest);
  });

  it("refuses a native reader for a Node slot before staging it", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const platform = process.arch === "arm64" ? "linux-x64-static" : "linux-arm64-static";
    const native = { ...irveReader("irve native"), platform } as const;
    const release = testRelease(2, { readers: readers({ irve: native }) });
    const intake = await t.operations.import(await t.publisher.publish(release), WHO);
    expect(intake.unsupported).toContain("charging/irve");
    expect(intake.release).toBeUndefined();
    expect((await t.operations.status()).release?.sequence).toBe(1);
  });

  it("is believed from the database only under the instance's own seal", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.sql`UPDATE conditions.importer_release SET attestation_ciphertext = '\\x00'`;
    const { report, plan } = await readRoleView(t.ctx, "heavy");
    expect(plan.bulk).toEqual([]);
    expect(report).toEqual({});
    // Another process, whose image is another one, runs nothing it cannot trace back.
    const elsewhere = { ...t.ctx, image: t.placed(testRelease(9)) };
    const view = await readRoleView(elsewhere, "primary");
    expect(view.plan.bulk).toEqual([]);
    expect(view.report.halted).toContain("that anyone vouches for");
    await t.operations.repair(WHO);
    expect((await readRoleView(elsewhere, "primary")).plan.bulk.map(({ id }) => id)).toEqual([
      IRVE,
    ]);
  });

  it("is kept while it is installed, staged, the one before or at work somewhere, and no longer", async () => {
    t = await testInstance();
    const held = async () =>
      (await t.sql`SELECT sequence FROM conditions.importer_release ORDER BY sequence`).map(
        (r) => r["sequence"],
      );
    const contents = async () =>
      Number((await t.sql`SELECT count(*) AS n FROM conditions.release_content`)[0]!["n"]);
    const start = await contents();
    let previous = await t.publisher.publish(
      testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) }),
    );
    let responder: NodeJS.Timeout | undefined;
    try {
      for (const sequence of [2, 3, 4]) {
        if (sequence > 2) {
          previous = await t.publisher.publish(
            testRelease(sequence, { readers: readers({ irve: irveReader(`irve ${sequence}`) }) }),
            { previous },
          );
        }
        const { release } = await t.operations.import(previous, WHO);
        if (sequence === 3) {
          // A process still runs the first release, which would be dropped otherwise.
          const first = (await t.operations.status()).previous!.digest;
          const heavy = await t.hold("heavy");
          const respond = createPreflightResponder(t.ctx);
          responder = setInterval(() => respond(heavy), 50);
          await t.sql`UPDATE conditions.ingest_role_lease SET release = ${first}`;
        }
        await t.apply({ release: { digest: release!.digest } });
      }
    } finally {
      clearInterval(responder);
    }
    expect(await held()).toEqual([1, 3, 4]);
    await t.release("heavy");
    const last = testRelease(5, { readers: readers({ irve: irveReader("irve 5") }) });
    await t.operations.import(await t.publisher.publish(last, { previous }), WHO);
    await t.approve(MINETUR);
    expect(await held()).toEqual([3, 4, 5]);
    // Each release brought a manifest and one reader; everything else is stored once.
    expect(await contents()).toBe(start + 2 + 2);
  });
});

describe("state its reader keeps", () => {
  beforeEach(readerOwnedCheckpoint);
  const keep = (version: number) => t.sql`
    INSERT INTO conditions.importer_checkpoint
      (source_id, scope, slot, version, revision, as_of, coverage, importer, data)
    VALUES (${GEONET}, 'source', 'hazards/geonet', ${version}, 7, '2027-01-01T00:00:00Z', '{}', 'test', 'x')
    ON CONFLICT (source_id, scope) DO UPDATE SET version = excluded.version`;
  const withState = (sequence: number, state: { version: number; reads: number[] }) =>
    testRelease(sequence, {
      readers: readers({ geonet: geonetReader(`geonet ${sequence}`, state) }),
    });

  function reassigned(sequence: number, format: "jma-xml" | "usgs") {
    const region = format === "jma-xml" ? "jp" : "global";
    const file = new URL(`../../../../feeds/hazards/${region}.jsonc`, import.meta.url);
    const { feeds, $schema } = parseJsonc(readFileSync(file, "utf8"), [], {
      allowTrailingComma: true,
    }) as {
      $schema: string;
      feeds: { format: string }[];
    };
    const definition = { ...feeds.find((f) => f.format === format), operator: "geonet" };
    return testRelease(sequence, {
      files: { "feeds/hazards/nz.jsonc": JSON.stringify({ $schema, feeds: [definition] }) },
      readers: readers({
        // Change just the feed assignment. Neither slot is retired.
        jma: {
          family: "hazards/jma",
          code: Buffer.from("jma-xml"),
          slots: servedBy("hazards/jma-xml"),
        },
        usgs: {
          family: "hazards/events",
          code: Buffer.from("usgs"),
          slots: servedBy("hazards/usgs"),
        },
      }),
    });
  }

  it("checks a reviewed replacement against the feed's actual former slot and retained state, even across a stateless interval", async () => {
    t = await testInstance();
    await t.approve(GEONET);
    const jma = reassigned(2, "jma-xml");
    const first = await t.publisher.publish(jma);
    await t.operations.import(first, WHO);
    const feeds = { [GEONET]: { paused: false } };
    const replace = { release: { digest: jma.digest }, feeds };
    expect((await t.operations.preview(replace)).blockers).toContainEqual(
      expect.objectContaining({ code: "no_way_back", feed: GEONET }),
    );
    await keep(1);
    const wrongSlot = expect.objectContaining({
      code: "state_unreadable",
      feed: GEONET,
      message: expect.stringMatching(/hazards\/geonet.*hazards\/jma-xml/),
      remedy: expect.stringContaining("new feed id"),
    });
    expect((await t.operations.preview(replace)).blockers).toContainEqual(wrongSlot);
    await t.operations.pause([GEONET], WHO);
    expect((await t.apply({ release: replace.release })).outcome).toBe("committed");
    const stateless = reassigned(3, "usgs");
    await t.operations.import(await t.publisher.publish(stateless, { previous: first }), WHO);
    expect((await t.apply({ release: { digest: stateless.digest }, feeds })).outcome).toBe(
      "committed",
    );
    await t.operations.pause([GEONET], WHO);
    const back = { release: { digest: jma.digest, downgrade: true as const } };
    expect((await t.apply(back)).outcome).toBe("committed");
    expect((await t.operations.preview({ feeds })).blockers).toContainEqual(wrongSlot);
    expect(await t.sql`SELECT slot, version FROM conditions.importer_checkpoint`).toEqual([
      { slot: "hazards/geonet", version: 1 },
    ]);
  });

  it("refuses a release that could not go on from it, and says what would", async () => {
    t = await testInstance({ image: withState(3, { version: 2, reads: [1, 2] }) });
    await t.approve(GEONET);
    await keep(2);
    const older = withState(2, { version: 1, reads: [1] });
    const newest = withState(4, { version: 2, reads: [2] });
    const first = await t.publisher.publish(older);
    await t.operations.import(first, WHO);
    const back = { release: { digest: older.digest, downgrade: true as const } };
    const decision = await t.apply(back);
    expect(decision.outcome).toBe("refused");
    expect(blockersOf(decision)).toMatchObject([
      {
        code: "state_unreadable",
        message: `${GEONET} keeps a state of version 2 (of 2027-01-01T00:00:00.000Z), and release 2 reads version 1`,
        remedy: `install a release that reads version 2, or pause ${GEONET} first`,
      },
    ]);
    // What the remedy says works, and the state is left as it is.
    await t.operations.pause([GEONET], WHO);
    expect((await t.apply(back)).outcome).toBe("committed");
    await t.operations.import(await t.publisher.publish(newest, { previous: first }), WHO);
    await t.apply({ release: { digest: newest.digest } });
    await t.operations.resumeFeeds(
      [{ id: GEONET, version: (await t.operations.feed(GEONET))!.version }],
      WHO,
    );
    expect((await t.operations.status()).feeds).toMatchObject([{ id: GEONET, approved: true }]);
    expect(await t.sql`SELECT version, revision::int FROM conditions.importer_checkpoint`).toEqual([
      { version: 2, revision: 7 },
    ]);
  });

  it("is not moved to a version the installed release could not read back", async () => {
    t = await testInstance({ image: withState(1, { version: 1, reads: [1] }) });
    await t.approve(GEONET);
    const jump = withState(2, { version: 2, reads: [1, 2] });
    await t.operations.import(await t.publisher.publish(jump), WHO);
    expect(
      (await t.operations.preview({ release: { digest: jump.digest } })).blockers,
    ).toMatchObject([
      {
        code: "no_way_back",
        remedy: expect.stringContaining("reads version 2 and still writes 1 first"),
      },
    ]);
  });
});

describe("an image", () => {
  const irveFile = "feeds/charging/fr.jsonc";

  it("with a newer release installs it at the next start, by the same rules, unless it is pinned", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const terms = CATALOGUE[irveFile]!.replace('"etalab-2.0"', '"ODbL-1.0"');
    const next = { ...t.ctx, image: t.placed(testRelease(2, { files: { [irveFile]: terms } })) };
    await t.apply({ release: { pinned: true } });
    await settleInstance(next);
    expect((await t.operations.status()).release).toMatchObject({ sequence: 1, pinned: true });
    await t.apply({ release: { pinned: false } });
    await settleInstance(next);
    const status = await new InstanceOperations(next).status();
    expect(status.release).toMatchObject({ sequence: 2, origin: "image" });
    // It grants nothing: the feed whose terms changed waits for a review of them.
    expect(status.feeds.map(({ id, approved }) => [id, approved])).toEqual([
      [MINETUR, true],
      [IRVE, false],
    ]);
    // The image before it, started again, does not take the instance back.
    await settleInstance(t.ctx);
    expect((await t.operations.status()).release?.sequence).toBe(2);
  });

  it("whose release cannot take over leaves the one before at work, and says so once", async () => {
    const state = (sequence: number, version: number) =>
      testRelease(sequence, {
        readers: readers({
          geonet: geonetReader(`geonet ${sequence}`, { version, reads: [version] }),
        }),
      });
    t = await testInstance({ image: state(1, 1) });
    await t.approve(GEONET);
    await t.sql`
      INSERT INTO conditions.importer_checkpoint
        (source_id, scope, slot, version, revision, as_of, coverage, importer, data)
      VALUES (${GEONET}, 'source', 'hazards/geonet', 1, 1, now(), '{}', 'test', 'x')`;
    const next = { ...t.ctx, image: t.placed(state(2, 2)) };
    await settleInstance(next);
    await settleInstance(next);
    const { release, decisions } = await new InstanceOperations(next).status();
    expect(release?.sequence).toBe(1);
    const refused = decisions.filter(({ outcome }) => outcome === "refused");
    expect(refused).toHaveLength(1);
    expect(blockersOf(refused[0]!).map(({ code }) => code)).toContain("state_unreadable");
    // The older release runs from the database: this image does not carry its readers.
    expect((await readRoleView(next, "primary")).plan.bulk.map(({ id }) => id)).toEqual([GEONET]);
  });
});

describe("an image that cannot take over", () => {
  const fuelFile = "feeds/fuel/es.jsonc";
  const irveFile = "feeds/charging/fr.jsonc";

  it.each([
    ["asks less often", '"cadenceSec": 1800', '"cadenceSec": 3600', /more often than every 3600 s/],
    [
      "keeps it disabled",
      '"tier": "authoritative",',
      '"tier": "authoritative", "disabled": { "reason": "it is gone", "since": "2026-12-01" },',
      /keeps it disabled \(it is gone\)/,
    ],
  ])(
    "since it %s than an own definition does, names that, and the service goes on",
    async (_what, was, is, why) => {
      t = await testInstance();
      await t.apply({
        local: { [MINETUR]: ownDefinition(fuelFile, { name: "My own" }) },
        feeds: { [MINETUR]: {}, [IRVE]: {} },
      });
      const files = { [fuelFile]: CATALOGUE[fuelFile]!.replace(was, is) };
      const next = { ...t.ctx, image: t.placed(testRelease(2, { files })) };
      const operations = new InstanceOperations(next);
      await settleInstance(next);
      await settleInstance(next);
      const { release, decisions } = await operations.status();
      expect(release?.sequence).toBe(1);
      const refused = decisions.filter(({ outcome }) => outcome === "refused");
      expect(refused).toMatchObject([{ actor: "image:2", action: "update" }]);
      expect(blockersOf(refused[0]!)).toMatchObject([
        {
          code: "catalogue",
          feed: MINETUR,
          message: expect.stringMatching(why),
          remedy: expect.stringContaining(`--undefine ${MINETUR}`),
        },
      ]);
      const { plan, report } = await readRoleView(next, "primary");
      expect(plan.bulk.map(({ id }) => id).sort()).toEqual([MINETUR, IRVE]);
      expect(report).toEqual({});

      // What the remedy says works.
      const change = { local: { [MINETUR]: null } };
      const expected = await operations.preview(change);
      await operations.apply({ ...WHO, change, expected });
      await settleInstance(next);
      expect((await operations.status()).release?.sequence).toBe(2);
    },
  );

  it("since an importer of it was withdrawn stops no feed the installed one still reads", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    const irve = release.manifest.artifacts.find(({ family }) => family === "charging/irve")!;
    const withdraw = [{ digest: irve.digest, reason: "broken", at: "2027-01-01T00:00:00Z" }];
    const first = await t.publisher.publish(testRelease(1));
    await t.operations.import(
      await t.publisher.publish(undefined, { previous: first, withdraw }),
      WHO,
    );
    const next = { ...t.ctx, image: t.placed(release) };
    await settleInstance(next);
    const at = await revision();
    await settleInstance(next);
    const { release: installed, decisions } = await new InstanceOperations(next).status();
    expect([installed?.sequence, await revision()]).toEqual([1, at]);
    expect(blockersOf(decisions[0]!)).toMatchObject([{ code: "withdrawn" }]);
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: null, generation: 1 });
    // Nor does an operator who tries to install it.
    const operations = new InstanceOperations(next);
    const change = { release: { digest: release.digest } };
    const expected = await operations.preview(change);
    expect(expected.restricts).toEqual([]);
    expect((await operations.apply({ ...WHO, change, expected })).outcome).toBe("refused");
    expect(await approvalOf(IRVE)).toMatchObject({ blocked: null, generation: 1 });
  });

  it("leaves a restored instance without a release running, with the way out on record", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    t = await testInstance({ settled: false });
    const { domain, region, definition } = ownDefinition(fuelFile);
    const quick = {
      ...definition,
      endpoints: { main: { url: "https://x.example.test/", cadenceSec: 60 } },
    };
    await t.sql`INSERT INTO conditions.local_feed (source_id, domain, region, definition)
      VALUES (${MINETUR}, ${domain}, ${region}, ${t.sql.json(quick)})`;
    await settleInstance(t.ctx);
    const { release, decisions } = await t.operations.status();
    expect([release, decisions[0]?.outcome]).toEqual([undefined, "refused"]);
    expect((await readRoleView(t.ctx, "primary")).report.halted).toContain("no importer release");
    expect(error.mock.calls.flat().join("\n")).not.toContain("undefined");
    error.mockRestore();
    await t.apply({ local: { [MINETUR]: null }, release: { digest: t.ctx.image.digest } });
    expect((await t.operations.status()).release?.sequence).toBe(1);
  });

  it("the first time, since an operator decided something meanwhile, tries again", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const image = t.placed(testRelease(2, { files: { [fuelFile]: `${CATALOGUE[fuelFile]} ` } }));
    let denied = false;
    const read = async (path: string) => {
      if (!denied) {
        denied = true;
        await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
      }
      return image.read(path);
    };
    await settleInstance({ ...t.ctx, image: { ...image, read } });
    expect([denied, (await t.operations.status()).release?.sequence]).toEqual([true, 2]);
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
  });

  it("still takes away what its terms do, once and on the record", async () => {
    const state = (sequence: number, version: number, files = {}) =>
      testRelease(sequence, {
        readers: readers({
          geonet: geonetReader(`geonet ${sequence}`, { version, reads: [version] }),
        }),
        files,
      });
    t = await testInstance({ image: state(1, 1) });
    await t.approve(GEONET, IRVE);
    await t.sql`
      INSERT INTO conditions.importer_checkpoint
        (source_id, scope, slot, version, revision, as_of, coverage, importer, data)
      VALUES (${GEONET}, 'source', 'hazards/geonet', 1, 1, now(), '{}', 'test', 'x')`;
    const terms = CATALOGUE[irveFile]!.replace('"terms": {', '"terms": { "redistribution": false,');
    const next = { ...t.ctx, image: t.placed(state(2, 2, { [irveFile]: terms })) };
    await settleInstance(next);
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
    expect(await approvalOf(GEONET)).toMatchObject({ review: expect.any(String), epoch: 0 });
    const [source] = await t.sql`
      SELECT effective_policy #>> '{permissions,redistribute}' AS redistribute
        FROM conditions.source WHERE id = ${IRVE}`;
    expect(source?.["redistribute"]).toBe("no");

    const at = await revision();
    await settleInstance(next);
    await settleInstance(next);
    const { release, decisions } = await new InstanceOperations(next).status();
    expect([release?.sequence, await revision()]).toEqual([1, at]);
    const records = decisions.filter(
      ({ actor, action }) => actor === "image:2" && action === "update",
    );
    expect(records).toMatchObject([
      { outcome: "restricted", result: { restricted: [{ id: IRVE }] } },
    ]);
    expect(blockersOf(records[0]!).map(({ code }) => code)).toContain("state_unreadable");
  });
});

describe("the configuration as a file", () => {
  it("brings another instance to the same choices, and none of its approvals", async () => {
    t = await testInstance();
    await t.apply({
      feeds: { [IRVE]: { cadence: { status: 900 } }, [GEONET]: { role: "heavy" } },
      release: { pinned: true },
    });
    const file = await t.operations.export();
    expect(file).toMatchObject({
      instance: "test.example.org",
      release: { sequence: 1, pinned: true },
      feeds: { [IRVE]: { cadence: { status: 900 } }, [GEONET]: { role: "heavy" } },
    });
    // Here it changes nothing, and after a change it goes back.
    const same = await t.operations.preview(await t.operations.changeOf(file));
    expect([same.feeds, same.blockers]).toEqual([[], []]);
    await t.apply({ feeds: { [MINETUR]: {}, [GEONET]: null } });
    const back = await t.operations.preview(await t.operations.changeOf(file));
    expect(back.feeds.map(({ id, actions }) => [id, actions])).toEqual([
      [MINETUR, ["end"]],
      [GEONET, ["wait"]],
    ]);

    const other = { ...t.ctx, instanceId: "other.example.org" };
    await t.sql`TRUNCATE conditions.source_approval, conditions.feed_setting`;
    const elsewhere = new InstanceOperations(other);
    const preview = await elsewhere.preview(await elsewhere.changeOf(file));
    expect(preview.feeds.map(({ id, actions }) => [id, actions])).toEqual([
      [IRVE, ["wait"]],
      [GEONET, ["wait"]],
    ]);
  });

  it("can define a feed of its own, within what the release established", async () => {
    t = await testInstance();
    const own = ownDefinition("feeds/fuel/es.jsonc", { operator: "mirror", name: "A mirror" });
    const id = t.operations.localId(own);
    expect(id).toBe("es-mirror-fuel");
    const change = { local: { [id]: own }, feeds: { [id]: {} } };
    expect((await t.operations.preview(change)).feeds).toMatchObject([
      { id, actions: ["approve"] },
    ]);
    await t.apply(change);
    expect((await readRoleView(t.ctx, "primary")).plan.bulk.map((feed) => feed.id)).toEqual([id]);
    await expect(t.operations.preview({ local: { "es-other-fuel": own } })).rejects.toThrow(
      "is that of es-mirror-fuel",
    );
    await t.apply({ local: { [id]: null }, feeds: { [id]: null } });
    expect(await approvalOf(id)).toMatchObject({ review: null });

    // One that holds a secret is refused before anything shows, records or stores it.
    const before = await everything();
    const keyed = {
      ...own,
      definition: {
        ...(own.definition as object),
        endpoints: {
          main: { url: "https://mirror.example.test/x?key=hunter-51a9", cadenceSec: 1800 },
        },
      },
    };
    const file = { ...(await t.operations.export()), local: [keyed] };
    for (const refused of [
      t.operations.preview({ local: { [id]: keyed } }),
      t.operations.changeOf(file).then((given) => t.operations.preview(given)),
    ]) {
      await expect(refused).rejects.toThrow(/holds a secret at endpoints\.main\.url/);
      await expect(refused).rejects.not.toThrow(/hunter/);
    }
    expect(await everything()).toBe(before);
  });
});
