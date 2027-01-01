import { switchAuthority } from "@openconditions/federation";
import { readInstanceRevision } from "@openconditions/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Adoption } from "../authority/lease.js";
import { SLOTS } from "../importers/registry.js";
import { createAdoption } from "../instance/adoption.js";
import { type RoleView, readRoleView } from "../instance/view.js";
import {
  GEONET,
  IRVE,
  irveReader,
  MINETUR,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";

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
    expect(process.steps).toEqual([
      ["retire", IRVE],
      ["take", MINETUR],
    ]);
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
  // No other reader is tried: where the image's own cannot be held, none can.
  t.ctx.image = t.placed(
    testRelease(1, { readers: readers({ irve: irveReader("never tried either") }) }),
  );
  await t.operations.pause([MINETUR], true, WHO);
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
