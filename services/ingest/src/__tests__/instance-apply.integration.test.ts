import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviewOf } from "../acquisition/review.js";
import { readApprovals } from "../acquisition/stored.js";
import { verifyArtifact } from "../importers/artifacts.js";
import { createPreflightResponder } from "../instance/adoption.js";
import type { Decision } from "../instance/decisions.js";
import { readRoleView } from "../instance/view.js";
import {
  CATALOGUE,
  GEONET,
  IRVE,
  irveReader,
  MINETUR,
  osmRelease,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

let t: TestInstance;
const ends: (() => void)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) end();
  await t?.close();
});

const approvalOf = async (id: string) => (await readApprovals(t.sql)).get(id);
const blockersOf = (decision: { result: unknown }) =>
  (decision.result as { blockers?: { code: string; message: string; remedy: string }[] })
    .blockers ?? [];

/** A live process that answers a preflight as its lease renewals would have it look for one. */
function answering(
  owner: Parameters<ReturnType<typeof createPreflightResponder>>[0],
  broken = new Map<string, string>(),
) {
  const respond = createPreflightResponder({ ...t.ctx, importers: tryingRunner(broken) });
  const timer = setInterval(() => respond(owner), 50);
  ends.push(() => clearInterval(timer));
}

/** An update that gives both feeds another reader and is staged here. */
async function updated() {
  await t.apply({ feeds: { [IRVE]: {}, [GEONET]: { role: "heavy" } } });
  const geonet = { ...readers().find(({ family }) => family === "hazards/geonet")! };
  const release = testRelease(2, {
    readers: readers({
      irve: irveReader("irve 2"),
      geonet: { ...geonet, code: Buffer.from("geonet 2") },
    }),
  });
  await t.operations.import(await t.publisher.publish(release), WHO);
  return { release: { digest: release.digest } };
}
const installed = async () => (await t.operations.status()).release?.sequence;

describe("an update is tried by every process at work before it is installed", () => {
  it("requires a live owner to read a changed manifest with identical readers", async () => {
    t = await testInstance();
    const release = testRelease(2);
    await t.operations.import(await t.publisher.publish(release), WHO);
    const heavy = await t.hold("heavy");
    const change = { release: { digest: release.digest } };
    const refused = await t.apply(change);
    expect(blockersOf(refused)[0]?.message).toContain("the heavy process cannot take it up");
    expect(await installed()).toBe(1);
    answering(heavy);
    expect((await t.apply(change)).outcome).toBe("committed");
  });

  it("requires the primary to try a changed auxiliary reader even without a selected feed", async () => {
    t = await testInstance({ image: osmRelease(1) });
    await t.approve(IRVE);
    const release = osmRelease(2);
    await t.operations.import(await t.publisher.publish(release), WHO);
    answering(await t.hold("primary"), new Map([["roads/osm", "cannot start the OSM reader"]]));
    const refused = await t.apply({ release: { digest: release.digest }, feeds: { [IRVE]: null } });
    expect((await approvalOf(IRVE))?.review).toBeNull();
    expect(blockersOf(refused)[0]?.message).toContain(
      "the primary process cannot take it up: roads/osm",
    );
    expect(await installed()).toBe(1);
  });

  it("refuses an update which drops the entire independent auxiliary family", async () => {
    t = await testInstance({ image: osmRelease(1) });
    const release = testRelease(2);
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = { release: { digest: release.digest } };
    const preview = await t.operations.preview(change);
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({
        code: "no_importer",
        message: expect.stringMatching(/roads\/osm/),
      }),
    );
    expect((await t.apply(change)).outcome).toBe("refused");
    expect(await installed()).toBe(1);
  });

  it("and goes through once each says that its readers run", async () => {
    t = await testInstance();
    const change = await updated();
    answering(await t.hold("primary"));
    answering(await t.hold("heavy"));
    expect(await t.apply(change)).toMatchObject({
      outcome: "committed",
      result: { waiting: [] },
    });
    expect(await installed()).toBe(2);
    expect(await t.sql`SELECT 1 FROM conditions.release_preflight`).toHaveLength(0);
  });

  it("and stays out while one cannot run it or does not say, unless its feeds are paused", async () => {
    t = await testInstance();
    const change = await updated();
    answering(await t.hold("primary"));
    const heavy = await t.hold("heavy");
    // It holds its role and answers nothing.
    const silent = await t.apply(change);
    expect(silent.outcome).toBe("refused");
    expect(blockersOf(silent)).toMatchObject([
      {
        code: "preflight",
        message: expect.stringContaining(
          "the heavy process cannot take it up: its process did not",
        ),
        remedy: expect.stringContaining("pause the feeds the heavy process polls"),
      },
    ]);
    answering(heavy, new Map([["hazards/geonet", "no such instruction"]]));
    const failing = await t.apply(change);
    expect(failing.outcome).toBe("refused");
    expect(blockersOf(failing)[0]?.message).toContain("no such instruction");
    expect(await installed()).toBe(1);
    expect(await approvalOf(IRVE)).toMatchObject({ generation: 1 });

    await t.operations.pause([GEONET], WHO);
    expect((await t.apply(change)).outcome).toBe("committed");
    expect(await installed()).toBe(2);
  });

  it("and is not held up by one that is not there, which tries it when it comes back", async () => {
    t = await testInstance();
    const change = await updated();
    answering(await t.hold("primary"));
    expect(await t.apply(change)).toMatchObject({
      outcome: "committed",
      result: { waiting: ["heavy"] },
    });
    const view = (broken: Map<string, string>) =>
      readRoleView({ ...t.ctx, importers: tryingRunner(broken) }, "heavy");
    const first = await view(new Map([["hazards/geonet", "no such instruction"]]));
    expect(first.plan.bulk).toEqual([]);
    expect(first.report.problems).toEqual({
      [GEONET]: { code: "importer", message: "hazards/geonet: no such instruction" },
    });
    expect((await view(new Map())).plan.bulk.map(({ id }) => id)).toEqual([GEONET]);
  });

  it("and is refused here first when this host cannot run it", async () => {
    t = await testInstance();
    const change = await updated();
    t.ctx.importers = tryingRunner(new Map([["charging/irve", "needs another kernel"]]));
    const decision = await t.apply(change);
    expect(blockersOf(decision)).toMatchObject([
      { message: "charging/irve: needs another kernel" },
    ]);
    expect(await installed()).toBe(1);
  });
});

describe("what a change takes away", () => {
  const irveFile = "feeds/charging/fr.jsonc";
  /** The publisher's catalogue says that the feed may not be passed on any more. */
  const stricter = CATALOGUE[irveFile]!.replace(
    '"terms": {',
    '"terms": { "redistribution": false,',
  );

  it("uses the same retained review when another use is restricted first", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    const release = testRelease(2, { files: { [irveFile]: stricter } });
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = {
      release: { digest: release.digest },
      feeds: { [IRVE]: { retained: true as const } },
    };
    const preview = await t.operations.preview(change);
    const review = preview.feeds[0]?.review;
    expect(review).toMatch(/\+retained$/);
    expect(await t.apply(change)).toMatchObject({
      outcome: "committed",
      review: { feeds: [{ id: IRVE, review, retained: preview.feeds[0]?.retained }] },
    });
    const approval = await approvalOf(IRVE);
    expect(review).toBe(`${reviewOf(approval!.epoch, approval!.review!)}+retained`);
  });

  it("does not restore a held use in the early transaction that restricts another", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    const before = await approvalOf(IRVE);
    const release = testRelease(2, { files: { [irveFile]: stricter } });
    await t.operations.import(await t.publisher.publish(release), WHO);
    t.ctx.importers = tryingRunner(new Map([["charging/irve", "broken"]]));
    const change = {
      release: { digest: release.digest },
      feeds: { [IRVE]: { retained: true as const } },
    };
    const outcome = await t.apply(change);
    expect(outcome).toMatchObject({ outcome: "restricted" });
    expect(blockersOf(outcome)).toMatchObject([{ code: "preflight" }]);
    const [row] = await t.sql`SELECT effective_policy -> 'permissions' AS permissions
      FROM conditions.source WHERE id = ${IRVE}`;
    expect(row?.["permissions"]).toMatchObject({ display: "no", redistribute: "no" });
    expect(await approvalOf(IRVE)).toEqual({ ...before, epoch: before!.epoch + 1 });
    t.ctx.importers = tryingRunner();
    expect(await t.apply(change)).toMatchObject({ outcome: "committed" });
    const [repaired] = await t.sql`SELECT effective_policy -> 'permissions' AS permissions
      FROM conditions.source WHERE id = ${IRVE}`;
    expect(repaired?.["permissions"]).toMatchObject({ display: "yes", redistribute: "no" });
    expect(await approvalOf(IRVE)).toMatchObject({
      epoch: before!.epoch + 1,
      review: expect.any(String),
    });
  });

  it("is in force before the rest is tried, and stays so when that fails", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const release = testRelease(2, {
      readers: readers({ irve: irveReader("irve 2") }),
      files: { [irveFile]: stricter },
    });
    await t.operations.import(await t.publisher.publish(release), WHO);
    t.ctx.importers = tryingRunner(new Map([["charging/irve", "broken"]]));
    const change = { release: { digest: release.digest }, feeds: { [IRVE]: {}, [MINETUR]: null } };
    const preview = await t.operations.preview(change);
    expect(preview.restricts.map(({ id }) => id)).toEqual([MINETUR, IRVE]);
    const decision = await t.apply(change);
    expect(decision).toMatchObject({ outcome: "restricted", revision: expect.any(Number) });
    expect(await installed()).toBe(1);
    expect(await approvalOf(IRVE)).toMatchObject({ review: null, epoch: 1 });
    expect(await approvalOf(MINETUR)).toMatchObject({ review: null, epoch: 1 });
    const [source] = await t.sql`
      SELECT effective_policy #>> '{permissions,redistribute}' AS redistribute
        FROM conditions.source WHERE id = ${IRVE}`;
    expect(source?.["redistribute"]).toBe("no");
    // Repeating the request repeats nothing: it is told what came of it, as is whoever asks later.
    const consent = {
      code: {
        publisher: "Test importers",
        digests: preview.release!.code.map(({ digest }) => digest),
      },
      ...(preview.capacity?.uncertain.length ? { uncertainCost: true as const } : {}),
    };
    await expect(t.operations.apply({ ...WHO, change, expected: preview })).rejects.toThrow(
      /cannot be repeated/,
    );
    expect(await t.operations.apply({ ...WHO, change, expected: preview, ...consent })).toEqual(
      decision,
    );
    expect(await t.operations.decision(preview.digest)).toEqual(decision);
  });

  it("is on the record from the moment it is in force, whatever becomes of its caller", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    await t.operations.import(await t.publisher.publish(release), WHO);
    const change = { release: { digest: release.digest }, feeds: { [MINETUR]: null } };
    const expected = await t.operations.preview(change);
    const request = {
      ...WHO,
      change,
      expected,
      code: {
        publisher: "Test importers",
        digests: expected.release!.code.map(({ digest }) => digest),
      },
    };
    let meanwhile: Decision | undefined;
    t.ctx.importers = tryingRunner(new Map(), async () => {
      // As another command, or the same one sent again, sees it meanwhile.
      meanwhile = await t.operations.decision(expected.digest);
      await expect(t.operations.apply(request)).rejects.toThrow(/cannot be repeated/);
    });
    const decision = await t.apply(change);
    expect(decision).toMatchObject({ outcome: "committed", baseRevision: 2, revision: 4 });
    expect(meanwhile).toMatchObject({
      ...WHO,
      outcome: "restricted",
      revision: 3,
      result: { restricted: [{ id: MINETUR }] },
    });
    expect(blockersOf(meanwhile!)).toMatchObject([{ code: "undecided" }]);
    // One decision, one record.
    expect(
      await t.sql`SELECT outcome FROM conditions.instance_decision WHERE preview = ${expected.digest}`,
    ).toEqual([{ outcome: "committed" }]);
  });

  it("leaves the importers of the rest where they are tried from", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const files = async () => (await readdir(join(t.directory, "importers"))).sort();
    const previous = await files();
    const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    await t.operations.import(await t.publisher.publish(release), WHO);
    t.ctx.importers = tryingRunner(new Map(), async (artifact) => {
      // The service takes up what was taken away, and tidies up after itself.
      await t.ctx.cache.tidy(t.sql);
      await verifyArtifact(artifact);
    });
    const change = { release: { digest: release.digest }, feeds: { [MINETUR]: null } };
    expect((await t.apply(change)).outcome).toBe("committed");

    // Once no release that is held has it, its file goes.
    const reader = release.manifest.artifacts.find((part) => part.family === "charging/irve");
    if (!reader) throw new Error("expected the new IRVE reader");
    expect(await files()).toEqual([...previous, `${reader.digest}.mjs`].sort());
    await t.sql`
      UPDATE conditions.instance_state SET release = previous_release, previous_release = NULL`;
    await t.sql`DELETE FROM conditions.importer_release WHERE digest = ${release.digest}`;
    await t.ctx.cache.tidy(t.sql);
    expect(await files()).toEqual(previous);
  });

  it("is not believed of a release its publisher took back", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const release = testRelease(2, { files: { [irveFile]: stricter } });
    const bundle = await t.publisher.publish(release);
    await t.operations.import(bundle, WHO);
    const withdrawn = { digest: release.digest, reason: "a mistake", at: "2027-01-01T00:00:00Z" };
    await t.operations.import(
      await t.publisher.publish(undefined, { previous: bundle, withdraw: [withdrawn] }),
      WHO,
    );
    const decision = await t.apply({ release: { digest: release.digest } });
    expect(decision.outcome).toBe("refused");
    expect(await approvalOf(IRVE)).toMatchObject({ review: expect.any(String), epoch: 0 });
  });
});

it("a withdrawal that comes in while its release is tried keeps that out", async () => {
  t = await testInstance();
  const release = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
  const bundle = await t.publisher.publish(release);
  await t.operations.import(bundle, WHO);
  const withdrawn = { digest: release.digest, reason: "a mistake", at: "2027-01-01T00:00:00Z" };
  const notice = await t.publisher.publish(undefined, { previous: bundle, withdraw: [withdrawn] });
  let told = false;
  t.ctx.importers = tryingRunner(new Map(), async () => {
    if (told) return;
    told = true;
    await t.operations.import(notice, WHO);
  });
  const decision = await t.apply({ release: { digest: release.digest }, feeds: { [IRVE]: {} } });
  expect([told, decision.outcome]).toEqual([true, "refused"]);
  expect(blockersOf(decision)[0]?.message).toContain("preview the change again");
  expect(await installed()).toBe(1);
  expect(await approvalOf(IRVE)).toBeUndefined();
});

describe("a denial", () => {
  it("made while an update is being tried goes first, and the update gives way", async () => {
    t = await testInstance();
    const change = await updated();
    const preview = await t.operations.preview(change);
    // The heavy process takes its time, which is when the operator denies the feed.
    await t.hold("heavy");
    const applying = t.operations.apply({
      ...WHO,
      change,
      expected: preview,
      code: {
        publisher: "Test importers",
        digests: preview.release!.code.map(({ digest }) => digest),
      },
    });
    await expect
      .poll(async () => (await t.sql`SELECT 1 FROM conditions.release_preflight`).length)
      .toBe(1);
    const denial = await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    expect(denial.denied).toEqual([IRVE]);
    await t.release("heavy");
    const decision = await applying;
    expect(decision.outcome).toBe("refused");
    expect(blockersOf(decision)[0]?.message).toContain("preview the change again");
    expect(await installed()).toBe(1);
    expect(await approvalOf(IRVE)).toMatchObject({ review: null, epoch: 1 });
    // The update itself is fine: previewed anew, it installs, and leaves the denial alone.
    expect((await t.apply(change)).outcome).toBe("committed");
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
  });

  it("needs no release, no reader and no process, and is on the record", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.sql`UPDATE conditions.importer_release SET attestation_ciphertext = '\\x00'`;
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display", "redistribute"] });
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
    const [record] = await t.sql`
      SELECT actor, reason, action, outcome, base_revision::int, revision::int, review
        FROM conditions.instance_decision ORDER BY id DESC LIMIT 1`;
    expect(record).toMatchObject({
      ...WHO,
      action: "deny",
      outcome: "restricted",
      base_revision: 2,
      revision: 3,
      review: { ids: [IRVE], uses: ["display", "redistribute"] },
    });
  });

  it("is lifted only by a review that says it covers what was kept", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    const plain = await t.operations.preview({ feeds: { [IRVE]: {} } });
    expect(plain.feeds).toMatchObject([
      { id: IRVE, actions: ["wait"], held: { uses: ["redistribute"], reason: "operator" } },
    ]);
    await t.apply({ feeds: { [IRVE]: {} } });
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
    await t.apply({ feeds: { [IRVE]: { retained: true } } });
    expect(await approvalOf(IRVE)).toMatchObject({ review: expect.any(String) });
    const [source] = await t.sql`
      SELECT effective_policy #>> '{permissions,redistribute}' AS redistribute
        FROM conditions.source WHERE id = ${IRVE}`;
    expect(source?.["redistribute"]).toBe("yes");
  });

  it("never lifts two holds in one decision, including directly embedded markers", async () => {
    t = await testInstance();
    await t.approve(IRVE, GEONET);
    await t.operations.deny({ ...WHO, ids: [IRVE, GEONET], uses: ["display"] });
    const marked = { retained: true as const };
    const change = { feeds: { [IRVE]: marked, [GEONET]: marked } };
    const waiting = await t.operations.preview({ feeds: { [IRVE]: {}, [GEONET]: {} } });
    expect(waiting.feeds.map(({ actions }) => actions)).toEqual([["wait"], ["wait"]]);
    await expect(t.operations.preview(change)).rejects.toThrow(/one feed/);
    await expect(t.operations.apply({ ...WHO, change, expected: waiting })).rejects.toThrow(
      /one feed/,
    );
    await t.apply({ feeds: { [IRVE]: marked } });
    expect(await approvalOf(IRVE)).toMatchObject({ review: expect.any(String) });
    expect(await approvalOf(GEONET)).toMatchObject({ review: null });
  });

  it("suppresses ordinary reviews immediately after denial and refuses a spent retained review", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["redistribute"] });
    const feed = await t.operations.feed(IRVE);
    expect(feed?.review).toBeUndefined();
    expect(feed?.held).toMatchObject({
      reason: "operator",
      uses: ["redistribute"],
      since: expect.any(String),
    });
    const role = await readRoleView(t.ctx, "primary");
    expect(role.plan.decisions.get(IRVE)?.required).toBeUndefined();
    const change = { feeds: { [IRVE]: { retained: true as const } } };
    const expected = await t.operations.preview(change);
    const review = expected.feeds[0]!.review!;
    expect(review).toMatch(/\+retained$/);
    const unmarked = await t.operations.preview({ feeds: { [IRVE]: { review } } });
    expect(unmarked.feeds).toMatchObject([{ actions: ["wait"] }]);
    expect(unmarked.feeds[0]?.review).toBeUndefined();
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    await expect(t.operations.apply({ ...WHO, change, expected })).rejects.toThrow(/revision/);
    const stale = await t.operations.preview({ feeds: { [IRVE]: { review, retained: true } } });
    expect(stale.feeds).toMatchObject([
      { actions: ["wait"], held: { uses: ["display", "redistribute"] } },
    ]);
    expect(stale.feeds[0]?.review).toBeUndefined();
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
  });

  it("counts only this feed's allowed uses, independent of subscribers and their coverage", async () => {
    const file = "feeds/hazards/nz.jsonc";
    const localOnly = CATALOGUE[file]!.replace('"terms": {', '"terms": { "redistribution": false,');
    t = await testInstance({ image: testRelease(1, { files: { [file]: localOnly } }) });
    await t.approve(GEONET);
    await writeSituations(t.sql, GEONET, [situationDraft("local", {}, GEONET)]);
    await t.operations.deny({ ...WHO, ids: [GEONET], uses: ["display"] });
    const repair = { feeds: { [GEONET]: { retained: true as const } } };
    const before = await t.operations.preview(repair);
    await t.sql`INSERT INTO conditions.federation_subscription
      (id, peer_id, filter, delivery_mode, status, created_at, updated_at) VALUES
      ('one', 'same', '{}', 'pull', 'active', now(), now()),
      ('two', 'same', '{"bbox":[-50,-40,-49,-39]}', 'sse', 'active', now(), now()),
      ('three', 'other', '{}', 'webhook', 'push_disabled', now(), now())`;
    await t.sql`INSERT INTO conditions.federation_blocklist (peer_id, created_by)
      VALUES ('other', 'test')`;
    const preview = await t.operations.preview(repair);
    expect(preview.digest).toBe(before.digest);
    expect(preview.feeds[0]?.retained).toEqual({
      kept: { features: 0, situations: 1, offers: 0, readings: 0, rawFiles: 0, fused: 0 },
      before: { read: 0, share: 0, copy: 0 },
      after: { read: 1, share: 0, copy: 0 },
    });
    expect((await t.operations.feed(GEONET))?.kept).toEqual(preview.feeds[0]?.retained?.kept);
  });

  it("excludes withdrawn records and counts derived and on-demand uses independently", async () => {
    t = await testInstance();
    await t.approve(GEONET);
    const drafts = ["one", "derived", "demand", "both", "gone"].map((id) =>
      situationDraft(id, {}, GEONET),
    );
    await writeSituations(t.sql, GEONET, drafts);
    await t.sql`UPDATE conditions.situation SET
      origin = CASE WHEN source_record_id IN ('derived','both') THEN 'derived' ELSE 'feed' END,
      access_mode = CASE WHEN source_record_id IN ('demand','both') THEN 'on_demand' ELSE 'bulk' END
      WHERE source_id = ${GEONET}`;
    await t.sql`UPDATE conditions.situation SET tombstone_reason = 'withdrawn', tombstoned_at = now()
      WHERE source_id = ${GEONET} AND source_record_id = 'gone'`;
    await t.operations.deny({ ...WHO, ids: [GEONET], uses: ["derive"] });
    const preview = await t.operations.preview({ feeds: { [GEONET]: { retained: true } } });
    expect(preview.feeds[0]?.retained).toMatchObject({
      kept: { situations: 4 },
      before: { read: 2, share: 2, copy: 1 },
      after: { read: 4, share: 4, copy: 2 },
    });
  });

  it("does not accept a larger retained scope that arrived during reader preflight", async () => {
    t = await testInstance();
    await t.approve(GEONET);
    await t.operations.deny({ ...WHO, ids: [GEONET], uses: ["display"] });
    t.ctx.importers = tryingRunner(new Map(), async () => {
      await writeSituations(t.sql, GEONET, [situationDraft("late", {}, GEONET)]);
    });
    const result = await t.apply({ feeds: { [GEONET]: { retained: true } } });
    expect(result.outcome).toBe("refused");
    expect(blockersOf(result)[0]?.message).toContain("retained");
    expect(await approvalOf(GEONET)).toMatchObject({ review: null });
  });
});

it("an update that was committed while its caller died is found, and not made again", async () => {
  t = await testInstance();
  const change = await updated();
  const preview = await t.operations.preview(change);
  const request = {
    ...WHO,
    change,
    expected: preview,
    code: {
      publisher: "Test importers",
      digests: preview.release!.code.map(({ digest }) => digest),
    },
  };
  const committed = await t.operations.apply(request);
  const { revision } = await t.operations.status();
  // The answer was lost. Others went on meanwhile; the same request still finds its decision.
  await t.operations.pause([IRVE], WHO);
  expect(await t.operations.apply(request)).toEqual(committed);
  expect(committed.revision).toBe(revision);
  expect(await approvalOf(IRVE)).toMatchObject({ blocked: "paused" });
});
