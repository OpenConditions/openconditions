import { writeFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { StalePreview } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { TRUST_ROOT } from "../releases/trust.js";
import {
  CATALOGUE,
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
import { TestPublisher } from "./helpers/releases.js";

let t: TestInstance;
afterEach(async () => await t?.close());
const current = async () =>
  (await t.sql`SELECT release FROM conditions.instance_state`)[0]?.["release"];
const approval = async (id: string) => (await readApprovals(t.sql)).get(id);
const changeRoot = async (name: string) =>
  writeFile(t.ctx.env[TRUST_ROOT]!, new TestPublisher(name).trustRoot);
const replace = async () => {
  t = await testInstance();
  await t.approve(IRVE);
  const path = "feeds/charging/fr.jsonc";
  const release = testRelease(2, {
    files: {
      [path]: CATALOGUE[path]!.replace('"terms": {', '"terms": { "redistribution": false,'),
    },
  });
  await t.operations.import(await t.publisher.publish(release), WHO);
  return { release: { digest: release.digest } };
};
it.each(["other", "same", "missing"])(
  "refuses an old stage when the deployment root is %s, including its terms",
  async (kind) => {
    const change = await replace();
    const expected = await t.operations.preview(change);
    expect(expected.restricts.map(({ id }) => id)).toContain(IRVE);
    if (kind === "missing") delete t.ctx.env[TRUST_ROOT];
    else await changeRoot(kind === "same" ? t.publisher.name : "different publisher");
    const after = await t.operations.preview(change);
    expect(after.blockers).toMatchObject([{ code: "not_offered" }]);
    expect(after.restricts).toEqual([]);
    await expect(t.operations.apply({ ...WHO, change, expected })).rejects.toThrow(StalePreview);
    expect((await t.apply(change)).outcome).toBe("refused");
    expect(await approval(IRVE)).toMatchObject({ epoch: 0, review: expect.any(String) });
  },
);

it("replays multiple signed rotations offline and keeps the selected release usable without the root", async () => {
  t = await testInstance();
  t.publisher.rotate();
  t.publisher.rotate();
  const release = testRelease(2);
  await t.operations.import(await t.publisher.publish(release), WHO);
  expect((await t.apply({ release: { digest: release.digest } })).outcome).toBe("committed");
  delete t.ctx.env[TRUST_ROOT];
  expect((await t.approve(IRVE)).outcome).toBe("committed");
  expect(await current()).toBe(release.digest);
});

async function downgrade() {
  t = await testInstance({ image: testRelease(3) });
  await t.approve(IRVE, MINETUR);
  const older = testRelease(2, { readers: readers({ irve: irveReader("older") }) });
  await t.operations.import(await t.publisher.publish(older), WHO);
  return { digest: older.digest };
}
it("uses the sealed sequence even when the previous catalogue cannot be opened", async () => {
  const release = await downgrade();
  t.ctx.image = {
    ...t.ctx.image,
    read: async () => {
      throw new Error("unavailable");
    },
  };
  await t.sql`UPDATE conditions.importer_trust SET expires_at = now() - interval '1 minute' WHERE name='timestamp'`;
  expect((await t.operations.preview({ release })).blockers.map(({ code }) => code)).toEqual([
    "older_release",
    "trust_expired",
  ]);
  expect((await t.apply({ release: { ...release, downgrade: true } })).outcome).toBe("refused");
  expect(await current()).toBe(t.ctx.image.digest);
});

it("needs deliberate recovery when the previous sequence is unknown and does not settle automatically", async () => {
  const release = await downgrade();
  const prior = t.ctx.image.digest;
  t.ctx.image = t.placed(testRelease(1));
  await t.sql`UPDATE conditions.importer_release SET attestation_ciphertext = 'x' WHERE digest=${prior}`;
  expect((await t.operations.preview({ release })).blockers).toMatchObject([
    { code: "older_release" },
  ]);
  await settleInstance(t.ctx);
  expect(await current()).toBe(prior);
  expect((await t.apply({ release: { ...release, downgrade: true } })).outcome).toBe("committed");
});

it.each([true, false])(
  "honors expiry during preflight with previous reduction %s",
  async (reduce) => {
    const release = await downgrade();
    t.ctx.importers = tryingRunner(new Map(), async () => {
      await t.sql`UPDATE conditions.importer_trust SET expires_at = now() - interval '1 minute' WHERE name='timestamp'`;
    });
    const result = await t.apply({
      release: { ...release, downgrade: true },
      ...(reduce ? { feeds: { [MINETUR]: null } } : {}),
    });
    expect(result.outcome).toBe(reduce ? "restricted" : "refused");
    expect(await current()).toBe(t.ctx.image.digest);
    expect((await approval(MINETUR))?.review === null).toBe(reduce);
  },
);

it("rechecks the deployment root after the trial", async () => {
  const release = await downgrade();
  t.ctx.importers = tryingRunner(new Map(), async () => await changeRoot("new publisher"));
  expect((await t.apply({ release: { ...release, downgrade: true } })).outcome).toBe("refused");
  expect(await current()).toBe(t.ctx.image.digest);
});

it("uses the intended sequence while a restored pin has no installation", async () => {
  t = await testInstance({ settled: false });
  await t.sql`INSERT INTO conditions.instance_state (revision,release_pinned) VALUES(1,true) ON CONFLICT (id) DO UPDATE SET release_pinned=true`;
  await t.sql`INSERT INTO conditions.instance_recovery (export_digest,exported_at,exported_revision,report)
    VALUES (${"0".repeat(64)},now(),1,'{"pin":{"sequence":3}}')`;
  expect(
    (await t.operations.preview({ release: { digest: t.ctx.image.digest } })).blockers,
  ).toMatchObject([{ code: "older_release", message: expect.stringContaining("release 3") }]);
});

it("checks the deadline again after the selection write and rolls that transaction back", async () => {
  const release = await downgrade();
  await t.sql`CREATE FUNCTION conditions.expire_trust() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE conditions.importer_trust SET expires_at = clock_timestamp() WHERE name='timestamp'; RETURN NULL; END $$`;
  await t.sql`CREATE TRIGGER expire_trust AFTER UPDATE OF release ON conditions.instance_state
    FOR EACH ROW EXECUTE FUNCTION conditions.expire_trust()`;
  expect((await t.apply({ release: { ...release, downgrade: true } })).outcome).toBe("refused");
  expect(await current()).toBe(t.ctx.image.digest);
});
