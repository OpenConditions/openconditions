import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { recordOf } from "../../tools/published-record.js";
import { refresh } from "../../tools/sign-release.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { type Bundle, encodeBundle, readBundleFile } from "../releases/bundle.js";
import { downloadBundle, releaseOrigin } from "../releases/origin.js";
import { ExecutionCache } from "../releases/store.js";
import { testInstance, testRelease, WHO } from "./helpers/instance.js";

it("carries a renewed decision, survives offline restart, and uses an expired archive only while still offered", async ({
  onTestFinished,
}) => {
  const t = await testInstance();
  onTestFinished(() => t.close());
  const path = (name: string) => join(t.directory, name);
  const older = testRelease(2);
  const expired = await t.publisher.publish(older, { now: new Date(Date.now() - 90 * 86400000) });
  const archive = path("openconditions-importers-2.bundle");
  await writeFile(archive, await encodeBundle(expired));
  await expect(t.operations.import(archive, WHO)).rejects.toThrow(/expired/);
  const carry = async (bundle: Bundle) => {
    const bytes = await encodeBundle(bundle);
    // The connected client and the transfer file get the very same response.
    const url = releaseOrigin({}).url;
    const online = await downloadBundle(
      {},
      {
        lookup: async () => [{ address: "93.184.215.14", family: 4 }],
        fetch: async (input) => {
          expect(String(input)).toBe(url);
          return new Response(new Uint8Array(bytes));
        },
      },
    );
    expect(online).toEqual(bundle);
    const file = path("openconditions-importers.bundle");
    await writeFile(file, bytes);
    return file;
  };
  const latest = testRelease(3);
  const second = await t.publisher.publish(latest, {
    previous: expired,
    now: new Date(Date.now() - 89 * 86400000),
  });
  const renewed = refresh(second, t.publisher.timestamp, new Date());
  const current = await carry(renewed);
  expect(await readFile(current)).not.toEqual(await encodeBundle(second));
  expect(await t.operations.import(current, WHO)).toMatchObject({
    release: { digest: latest.digest },
  });
  expect(await t.apply({ release: { digest: latest.digest } })).toMatchObject({
    outcome: "committed",
  });
  const restart = { ...t.ctx, cache: new ExecutionCache(path("new-cache")) };
  await settleInstance(restart);
  const operations = new InstanceOperations(restart);
  expect(await operations.status()).toMatchObject({
    release: { digest: latest.digest },
    trust: { current: true },
  });
  const withdraw = (digest: string) => ({
    digest,
    reason: "retired",
    at: new Date().toISOString(),
  });
  const notice = await t.publisher.publish(undefined, {
    previous: renewed,
    withdraw: [withdraw(latest.digest)],
  });
  expect(notice.content.size).toBe(0);
  const decision = await operations.import(await carry(notice), WHO);
  expect(decision).toMatchObject({
    offered: [{ sequence: 2, digest: older.digest }],
    withdrawn: [latest.digest],
  });
  expect(decision.release).toBeUndefined();
  expect(await operations.import(archive, WHO)).toMatchObject({
    release: { digest: older.digest },
    currentUntil: decision.currentUntil,
  });
  expect((await operations.status()).staged?.digest).toBe(older.digest);
  const last = await t.publisher.publish(undefined, {
    previous: notice,
    withdraw: [withdraw(older.digest)],
  });
  await operations.import(await carry(last), WHO);
  await expect(operations.import(archive, WHO)).rejects.toThrow();
  expect(await operations.status()).toMatchObject({
    trust: { offered: [] },
    withdrawn: expect.arrayContaining([
      { digest: older.digest, reason: "retired" },
      { digest: latest.digest, reason: "retired" },
    ]),
  });
});

it("packages one still-offered archive with the complete current root chain for a new offline installation", async ({
  onTestFinished,
}) => {
  const t = await testInstance();
  onTestFinished(() => t.close());
  const path = (name: string) => join(t.directory, name);
  const release = testRelease(2);
  const old = await t.publisher.publish(release, { now: new Date(Date.now() - 90 * 86400000) });
  const newer = testRelease(3);
  const second = await t.publisher.publish(newer, { previous: old });
  t.publisher.rotate();
  t.publisher.rotate();
  const takeBack = (digest: string) => ({
    digest,
    reason: "withdrawn",
    at: new Date().toISOString(),
  });
  const latest = await t.publisher.publish(undefined, {
    previous: second,
    withdraw: [takeBack(newer.digest)],
  });
  const roots = path("roots");
  await mkdir(roots);
  for (const [index, root] of t.publisher.roots.entries())
    await writeFile(join(roots, `${index + 1}.root.json`), root);
  await writeFile(join(roots, "published.json"), JSON.stringify(recordOf(latest)));
  const pack = async (current: Bundle, archive: Bundle) => {
    await writeFile(path("current"), await encodeBundle(current));
    await writeFile(path("archive"), await encodeBundle(archive));
    return spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "tools/publish-release.ts",
        "offline",
        path("current"),
        "--archive",
        path("archive"),
        "--roots",
        roots,
        "--out",
        path("carried"),
      ],
      {
        cwd: join(import.meta.dirname, "../.."),
        env: { NODE_ENV: "test", PATH: process.env.PATH },
        encoding: "utf8",
      },
    );
  };
  const result = await pack(latest, old);
  expect(result.status, result.stderr).toBe(0);
  const complete = await readBundleFile(path("carried"));
  expect(complete.metadata).toEqual(latest.metadata);
  expect(complete.content).toEqual(old.content);
  const request = "offline-0123456789";
  const intake = await t.operations.import(path("carried"), { ...WHO, request });
  expect(intake).toMatchObject({
    release: { digest: release.digest },
    withdrawn: [newer.digest],
  });
  expect(intake.stagingFailure).toBeUndefined();
  expect((await t.operations.status()).staged?.digest).toBe(release.digest);
  expect((await t.operations.requested(request))?.result).toEqual({ blocked: [], intake });
  expect((await pack(latest, second)).stderr).toContain("no longer offers");
  expect((await pack(old, old)).stderr).toContain("not signed by a key that stands");
  expect((await pack(latest, { ...old, content: new Map() })).stderr).toContain("archive lacks");
  const part = release.manifest.artifacts[0]!.digest;
  const withdrawn = await t.publisher.publish(undefined, {
    previous: latest,
    withdraw: [takeBack(part)],
  });
  expect((await pack(withdrawn, old)).stderr).toContain("was withdrawn");
}, 30000);
