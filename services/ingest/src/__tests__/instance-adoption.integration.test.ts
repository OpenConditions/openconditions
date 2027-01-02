import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { switchAuthority } from "@openconditions/federation";
import { readInstanceRevision } from "@openconditions/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Adoption } from "../authority/lease.js";
import { SLOTS } from "../importers/registry.js";
import { createAdoption } from "../instance/adoption.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { type RoleView, readRoleView } from "../instance/view.js";
import { statusLines } from "../ops/instance-text.js";
import { ExecutionCache } from "../releases/store.js";
import {
  CATALOGUE,
  GEONET,
  IRVE,
  irveReader,
  MINETUR,
  PARKREG,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";
import { damageStoredReader, servedBy } from "./helpers/releases.js";

const FAMILIES = readers().map(({ family }) => family);

let t: TestInstance;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
});

/** A process that follows the instance, with what it did in the order it did it. */
async function following(role: "primary" | "heavy" = "primary") {
  const initial = await readRoleView(t.ctx, role);
  const steps: unknown[][] = [];
  let view: RoleView = initial;
  const adopted: Adoption[] = [];
  const follow = createAdoption({
    ctx: t.ctx,
    role,
    initial,
    polled: () => view.plan.bulk.map(({ id }) => id),
    retire: (ids) => steps.push(["retire", ...ids]),
    take: (next) => {
      view = next;
      steps.push(["take", ...next.plan.bulk.map(({ id }) => id).sort()]);
    },
    onRestricted: () => steps.push(["clean up"]),
    adopted: (adoption) => {
      adopted.push(adoption);
    },
  });
  return {
    steps,
    adopted,
    view: () => view,
    /** What a renewal of its lease tells it. */
    renewed: async () => follow(await readInstanceRevision(t.sql)),
  };
}

describe("a process that follows the instance", () => {
  it("takes up what is new, and ends what was taken away before it looks at the rest", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const process = await following();
    await t.approve(GEONET);
    await process.renewed();
    expect(process.steps).toEqual([["take", MINETUR, IRVE, GEONET]]);
    process.steps.length = 0;
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    await process.renewed();
    expect(process.steps).toEqual([["retire", IRVE], ["clean up"], ["take", MINETUR, GEONET]]);
    const { revision } = await t.operations.status();
    expect(process.adopted.at(-1)).toMatchObject({ revision, report: {} });
    // Told the same again by the next renewal, it does nothing.
    await process.renewed();
    expect(process.steps).toHaveLength(3);
  });

  it("gives a feed to the other role, which takes it up", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const [primary, heavy] = [await following(), await following("heavy")];
    await t.apply({ feeds: { [MINETUR]: { role: "heavy" } } });
    await Promise.all([primary.renewed(), heavy.renewed()]);
    expect(primary.steps).toEqual([
      ["retire", MINETUR],
      ["take", IRVE],
    ]);
    expect(heavy.steps).toEqual([["take", MINETUR]]);
  });

  it("leaves a source to the peer that speaks for it, and schedules it again once it is this instance's own", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const process = await following();
    const choose = (origin: string | null) =>
      switchAuthority(t.sql, {
        sourceId: IRVE,
        origin,
        by: "test",
        now: new Date().toISOString(),
      });
    await choose("peer.example.org");
    await process.renewed();
    expect(process.steps).toEqual([["retire", IRVE], ["clean up"], ["take", MINETUR]]);
    expect(process.view().plan.decisions.get(IRVE)?.state).toBe("received");

    // The choice outlasts every other decision about the instance.
    await t.approve(GEONET);
    await process.renewed();
    expect(process.steps.at(-1)).toEqual(["take", MINETUR, GEONET]);

    await choose(null);
    await process.renewed();
    expect(process.steps.at(-1)).toEqual(["take", MINETUR, IRVE, GEONET]);
  });

  it("does not say it adopted what it could not read, and ends withdrawn work all the same", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const process = await following();
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    // What it reads the release from is not to be had just now.
    const { image } = t.ctx;
    t.ctx.image = { ...image, read: () => Promise.reject(new Error("the disk is away")) };
    await process.renewed();
    // Its own image is no answer either: it stops everything and says why.
    expect(process.steps).toEqual([["retire", IRVE], ["clean up"]]);
    expect(process.adopted).toEqual([]);
    expect(error).toHaveBeenCalled();
    t.ctx.image = image;
    await process.renewed();
    expect(process.steps.at(-1)).toEqual(["take", MINETUR]);
    expect(process.adopted).toHaveLength(1);
  });

  it("reads each feed by the release that is committed, unchanged ones as before", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const process = await following();
    const digestOf = async (view: RoleView, family: string) =>
      view.release.manifest.artifacts.find((a) => a.family === family)?.digest;
    const before = process.view();
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    await t.operations.import(await t.publisher.publish(release), WHO);
    await t.apply({ release: { digest: release.digest } });
    await process.renewed();
    expect(process.steps).toEqual([["take", MINETUR, IRVE]]);
    expect(process.adopted.at(-1)).toMatchObject({ release: release.digest });
    const after = process.view();
    expect(await digestOf(after, "fuel/registers")).toBe(await digestOf(before, "fuel/registers"));
    expect(await digestOf(after, "charging/irve")).not.toBe(
      await digestOf(before, "charging/irve"),
    );
  });
});

it.each(["same", "shared", "different", "absent"] as const)(
  "a cold process reads only the installed artifacts with image defaults %s",
  async (defaults) => {
    t = await testInstance();
    const selected =
      defaults === "same"
        ? t.ctx.image
        : testRelease(2, {
            readers: readers({
              irve: irveReader("irve 2"),
              ...(defaults === "different"
                ? {
                    minetur: {
                      family: "fuel/registers",
                      code: Buffer.from("fuel 2"),
                      slots: servedBy("fuel/minetur"),
                    },
                  }
                : {}),
            }),
          });
    if (defaults !== "same") await t.operations.import(await t.publisher.publish(selected), WHO);
    expect(
      (
        await t.apply({
          release: { digest: selected.digest },
          feeds: { [IRVE]: {}, [MINETUR]: { role: "heavy" } },
        })
      ).outcome,
    ).toBe("committed");
    const locate = vi.fn(async () => {
      throw new Error("no image readers");
    });
    const image = defaults === "absent" ? undefined : { ...t.ctx.image, locate };
    for (const [role, id, family] of [
      ["primary", IRVE, "charging/irve"],
      ["heavy", MINETUR, "fuel/registers"],
    ] as const) {
      const tried: string[] = [];
      const ctx = {
        ...t.ctx,
        image,
        cache: new ExecutionCache(join(t.directory, role)),
        importers: tryingRunner(new Map(), async (artifact) => {
          tried.push(artifact.family);
        }),
      };
      if (role === "primary") await settleInstance(ctx);
      const status = await new InstanceOperations(ctx).status();
      expect(status.image?.digest).toBe(image?.digest);
      expect(statusLines(status).join("\n").includes("this image")).toBe(image !== undefined);
      expect(status.release?.digest).toBe(selected.digest);
      const view = await readRoleView(ctx, role);
      expect(view.report).toEqual({});
      expect(view.plan.bulk.map((feed) => feed.id)).toEqual([id]);
      const artifact = await view.importers.artifact(family);
      expect(await readFile(artifact.path)).toEqual(
        await selected.read(`importers/${artifact.file}`),
      );
      await readRoleView(ctx, role);
      expect(tried).toEqual([family]);
    }
    expect(locate).not.toHaveBeenCalled();
  },
);

it("does not substitute an image reader for a damaged installed copy, or stop unrelated families", async () => {
  t = await testInstance();
  await t.approve(IRVE, MINETUR);
  const irve = t.ctx.image.manifest.artifacts.find((a) => a.family === "charging/irve")!;
  await damageStoredReader(t.sql, irve.digest);
  const view = await readRoleView(
    { ...t.ctx, cache: new ExecutionCache(join(t.directory, "blank")) },
    "primary",
  );
  expect(view.report.problems?.[IRVE]?.message).toContain("altered");
  expect(view.plan.bulk.map((feed) => feed.id)).toEqual([MINETUR]);
  await expect(view.importers.artifact(irve.family)).rejects.toThrow("altered");
});

it("requires a release before taking up work without defaults", async () => {
  t = await testInstance({ settled: false });
  await expect(readRoleView({ ...t.ctx, image: undefined }, "primary")).rejects.toThrow(
    /no importer release/,
  );
});

it.each(["primary", "heavy"] as const)(
  "a %s process that describes a format otherwise than the installed release does leaves its feeds out",
  async (role) => {
    t = await testInstance();
    await t.apply({ feeds: { [IRVE]: { role }, [MINETUR]: { role } }, release: { pinned: true } });
    expect((await readRoleView(t.ctx, role)).report).toEqual({});
    // Another build of the service, to which what a payload leaves out means something else.
    const known = SLOTS.get("fuel/minetur")!;
    const get = SLOTS.get.bind(SLOTS);
    vi.spyOn(SLOTS, "get").mockImplementation((slot) =>
      slot === "fuel/minetur"
        ? { ...known, completeness: { ...known.completeness, absence: "kept" } }
        : get(slot),
    );
    const { plan, report } = await readRoleView(t.ctx, role);
    expect(plan.bulk.map(({ id }) => id)).toEqual([IRVE]);
    expect(report.problems).toEqual({
      [MINETUR]: {
        code: "slot",
        message: expect.stringContaining("another description of fuel/minetur"),
      },
    });
  },
);

it("a process whose host cannot hold an importer works for no feed, and says what it takes", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  t = await testInstance({
    image: testRelease(1, { readers: readers({ irve: irveReader("never tried") }) }),
  });
  await t.approve(IRVE, MINETUR);
  const process = await following();
  const why = "importers need Linux 5.9 or later";
  t.ctx.importers = tryingRunner(new Map([["charging/irve", why]]));
  await t.operations.pause([MINETUR], WHO);
  await process.renewed();
  expect(process.view().plan.bulk).toEqual([]);
  expect(process.adopted.at(-1)?.report.halted).toContain(why);
  expect(error.mock.calls.flat().join("\n")).toContain(why);
  t.ctx.importers = tryingRunner();
  expect((await readRoleView(t.ctx, "primary")).report.halted).toBeUndefined();
});

it("a process of another version leaves out what it would read otherwise, and nothing else", async () => {
  t = await testInstance();
  await t.approve(IRVE, MINETUR);
  // Another build of the service, by which the feed would be read with other addresses.
  await t.sql`UPDATE conditions.source_approval SET execution = 'x0.other' WHERE source_id = ${IRVE}`;
  const { plan, report } = await readRoleView(t.ctx, "primary");
  expect(plan.bulk.map(({ id }) => id)).toEqual([MINETUR]);
  expect(report.problems).toEqual({
    [IRVE]: {
      code: "version",
      message: "this version of the service reads it otherwise than it is committed",
    },
  });
});

/** What the process of a role says its feeds need their operator for. */
const attention = async (
  role: "primary" | "heavy" = "primary",
  broken?: ReadonlyMap<string, string>,
) =>
  Object.fromEntries(
    (await readRoleView({ ...t.ctx, importers: tryingRunner(broken) }, role)).attention,
  );

it("says what each of its feeds needs its operator for, and nothing of one that was stopped", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  t = await testInstance();
  await t.approve(IRVE, MINETUR, GEONET);
  await t.apply({ feeds: { [PARKREG]: { role: "heavy" } } });
  expect([await attention(), await attention("heavy")]).toEqual([{}, {}]);

  // Other requests than were approved, of one that is polled and of one that is paused.
  await t.operations.pause([MINETUR], WHO);
  const asksMore = (path: string) =>
    CATALOGUE[path]!.replace(/"url": "([^"]+)"/, (_, url: string) => `"url": "${url}?v=2"`);
  const changed = testRelease(2, {
    files: Object.fromEntries(
      ["feeds/charging/fr.jsonc", "feeds/fuel/es.jsonc"].map((path) => [path, asksMore(path)]),
    ),
  });
  const bundle = await t.publisher.publish(changed);
  await t.operations.import(bundle, WHO);
  await t.apply({ release: { digest: changed.digest } });
  const waiting = (await t.operations.status()).feeds.filter(({ approved }) => !approved);
  expect(waiting.map(({ id }) => id).sort()).toEqual([MINETUR, IRVE].sort());
  expect(await attention()).toEqual({ [IRVE]: "review" });
  await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
  expect(await attention()).toEqual({});

  // The reader of one is taken back, and that of another does not start.
  const artifact = (family: string) => changed.manifest.artifacts.find((a) => a.family === family)!;
  const notice = await t.publisher.publish(undefined, {
    previous: bundle,
    withdraw: [
      { digest: artifact("hazards/geonet").digest, reason: "broken", at: "2027-01-01T00:00:00Z" },
    ],
  });
  await t.operations.import({ ...notice, content: new Map() }, WHO);
  expect(await attention()).toEqual({ [GEONET]: "withdrawn" });
  const broken = new Map([["parking/parkreg", "it does not start"]]);
  expect(await attention("heavy", broken)).toEqual({ [PARKREG]: "problem" });
  await t.sql`SELECT conditions.after_restore('nightly', now())`;
  expect([await attention(), await attention("heavy")]).toEqual([{}, {}]);
  expect(error).not.toHaveBeenCalled();
});

it.each(["primary", "heavy"] as const)(
  "a %s process that polls nothing yet still says that its host holds no importer",
  async (role) => {
    const why = "importers need Linux 5.9 or later";
    const broken = new Map(FAMILIES.map((family) => [family, why]));
    t = await testInstance();
    const tried: string[] = [];
    t.ctx.importers = tryingRunner(broken, async ({ family }) => {
      tried.push(family);
    });
    expect((await readRoleView(t.ctx, role)).report.halted).toBe(
      `no importer can run here: ${tried[0]}: ${why}`,
    );
    expect(tried).toHaveLength(1);
    // One that runs is asked once.
    t.ctx.importers = tryingRunner(new Map(), async ({ family }) => {
      tried.push(family);
    });
    for (let i = 0; i < 2; i++) {
      expect((await readRoleView(t.ctx, role)).report).toEqual({});
    }
    expect(tried).toHaveLength(2);
  },
);

it("says why no importer runs where that kept the first release out", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  t = await testInstance({ settled: false });
  const why = "importers need Linux 5.9 or later";
  t.ctx.importers = tryingRunner(new Map(FAMILIES.map((family) => [family, why])));
  const { halted } = (await readRoleView(t.ctx, "primary")).report;
  expect(halted).toMatch(/^no importer can run here: .*importers need Linux 5\.9 or later$/);
});
