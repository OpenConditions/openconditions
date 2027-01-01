import { spawnSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostKey } from "@openconditions/importer-contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeBundle, readBundleFile } from "../releases/bundle.js";
import { HOST_PAIR } from "../releases/host.js";
import { RELEASE_MANIFEST } from "../releases/release.js";
import { verifyTrust } from "../releases/trust.js";
import { memoryRelease, servedBy } from "./helpers/releases.js";

const SERVICE = fileURLToPath(new URL("../../", import.meta.url));
// Only the model and the contract are built in a checkout with signing keys.
// Enforce that boundary even when these tests run after a full workspace build.
const publicationImports = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(name, context, next) {
      if (name.startsWith("@openconditions/") &&
          !["@openconditions/model", "@openconditions/importer-contract"].includes(name))
        throw new Error("unbuilt workspace in publication: " + name);
      return next(name, context);
    }
  });
`)}`;
const pem = (key: KeyObject) =>
  key.export({ type: key.type === "public" ? "spki" : "pkcs8", format: "pem" }).toString();

/** The publication as the workflow and the ceremony run it, each command a process of its own. */
describe("publishing an importer release", () => {
  let directory: string;
  const at = (name: string) => join(directory, name);
  const keys = Object.fromEntries(
    ["a", "b", "c", "release", "timestamp", "next-release"].map((name) => [
      name,
      generateKeyPairSync("ed25519"),
    ]),
  );
  const run = (args: string[], env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", publicationImports, "tools/publish-release.ts", ...args],
      { cwd: SERVICE, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", ...env } },
    );
    return { status, stdout, stderr };
  };
  const ok = (args: string[], env?: Record<string, string>) => {
    const { status, stdout, stderr } = run(args, env);
    expect(status, stderr).toBe(0);
    return stdout;
  };
  const signing = (release = "release") => ({
    IMPORTER_RELEASE_KEY: pem(keys[release]?.privateKey as KeyObject),
    IMPORTER_TIMESTAMP_KEY: pem(keys["timestamp"]?.privateKey as KeyObject),
  });
  const ceremony = (version: number, release: string) => {
    const path = at(`trust/${version}.root.json`);
    ok([
      ...["create-root", "--publisher", "Example", "--version", `${version}`, "--threshold", "2"],
      ...["a", "b", "c"].flatMap((name) => ["--root-key", at(`${name}.pub`)]),
      ...["--release-key", at(`${release}.pub`), "--timestamp-key", at("timestamp.pub")],
      ...["--out", path],
    ]);
    for (const name of ["a", "c"]) ok(["sign-root", path, "--key", at(`${name}.pem`)]);
  };
  const reviewed = async (sequence: number) => {
    const release = memoryRelease(sequence, {
      readers: [
        {
          family: "charging/irve",
          code: Buffer.from(`reader ${sequence}`),
          slots: servedBy("charging/irve"),
        },
      ],
    });
    for (const [path, bytes] of [[RELEASE_MANIFEST, release.bytes] as const, ...release.contents]) {
      await mkdir(dirname(at(`${sequence}/${path}`)), { recursive: true });
      await writeFile(at(`${sequence}/${path}`), bytes);
    }
    return release;
  };
  const roots = () => ["--roots", at("trust")];
  /** Records what was published, as the owners do in a pull request. */
  const record = async (bundle?: string) =>
    writeFile(
      at("trust/published.json"),
      bundle === undefined
        ? '{ "targets": null, "withdrawn": [] }'
        : ok(["record", at(bundle), ...roots()]),
    );
  const decision = async (bundle: string) =>
    verifyTrust(await readFile(at("trust/1.root.json")), [], await readBundleFile(at(bundle)));

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "oc-publication-"));
    await mkdir(at("trust"));
    for (const [name, { publicKey, privateKey }] of Object.entries(keys)) {
      await writeFile(at(`${name}.pub`), pem(publicKey));
      await writeFile(at(`${name}.pem`), pem(privateKey));
    }
    ceremony(1, "release");
    await record();
  });
  afterAll(() => rm(directory, { recursive: true, force: true }));

  it("signs what was reviewed, renews, withdraws and survives a new key", async () => {
    const first = await reviewed(1);
    const description = ok(["describe", at("1")]);
    expect(description).toContain("changes since nothing published");
    expect(description).toContain(hostKey(HOST_PAIR));
    ok(["sign", at("1"), "--out", at("one"), ...roots()], signing());
    expect(ok(["verify", at("one"), "--release", at("1"), ...roots()])).toContain(
      "holds release 1 as it was reviewed",
    );

    const previous = (name: string) => ["--previous", at(name), ...roots()];
    await record("one");
    ok(["refresh", "--out", at("renewed"), ...previous("one")], {
      IMPORTER_TIMESTAMP_KEY: signing().IMPORTER_TIMESTAMP_KEY,
    });
    expect([...(await decision("renewed")).releases.keys()]).toEqual([1]);
    ok(["offline", at("renewed"), "--archive", at("one"), "--out", at("transfer"), ...roots()]);
    expect((await decision("transfer")).releases.get(1)?.digest).toBe(first.digest);

    // A new release key signs on from what the one before it signed, if told to.
    ceremony(2, "next-release");
    const second = await reviewed(2);
    const sign = ["sign", at("2"), "--out", at("two"), ...previous("renewed")];
    expect(run(sign, signing("next-release")).stderr).toContain("not signed by a key that stands");
    ok([...sign, "--rotated"], signing("next-release"));
    expect((await decision("two")).releases.get(2)?.digest).toBe(second.digest);

    const withdraw = ["withdraw", first.digest, "--reason", "reads prices wrong"];
    ok([...withdraw, "--out", at("three"), ...previous("two")], signing("next-release"));
    await record("three");
    const last = await decision("three");
    expect([...last.releases.keys()]).toEqual([2]);
    expect(last.withdrawn).toMatchObject([{ digest: first.digest, reason: "reads prices wrong" }]);

    // A bundle from before the withdrawal is signed like any other, and stands no more.
    const key = { IMPORTER_TIMESTAMP_KEY: signing().IMPORTER_TIMESTAMP_KEY };
    const renew = (name: string) => run(["refresh", "--out", at("again"), ...previous(name)], key);
    expect(renew("two")).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("which version 3 superseded"),
    });
    await reviewed(5);
    for (const command of [
      ["describe", at("5")],
      ["sign", at("5"), "--out", at("again")],
      [...withdraw, "--out", at("again")],
    ]) {
      const { status, stderr } = run([...command, ...previous("two")], signing("next-release"));
      expect({ status, stderr }).toMatchObject({
        status: 1,
        stderr: expect.stringContaining("superseded"),
      });
    }
    const unheard = run(
      ["sign", at("5"), "--out", at("again"), ...roots()],
      signing("next-release"),
    );
    expect(unheard.stderr).toContain("version 3 was published: sign on from that");
    expect(renew("three").status).toBe(0);

    // What nobody recorded yet is signed on from by hand alone.
    ok(["sign", at("5"), "--out", at("five"), ...previous("three")], signing("next-release"));
    expect(renew("five").stderr).toContain("not recorded in published.json yet");
    expect((await decision("five")).withdrawn).toMatchObject([{ digest: first.digest }]);
  }, 60_000);

  it("never loses a withdrawal that is on record, whatever it signs on from", async () => {
    const digest = "e".repeat(64);
    const entry = { digest, reason: "a mistake", at: "2027-01-01T00:00:00Z" };
    await record();
    const release = await reviewed(6);
    ok(["sign", at("6"), "--out", at("six"), ...roots()], signing("next-release"));
    const { targets } = JSON.parse(ok(["record", at("six"), ...roots()])) as { targets: object };
    await writeFile(at("trust/published.json"), JSON.stringify({ targets, withdrawn: [entry] }));
    const key = { IMPORTER_TIMESTAMP_KEY: signing().IMPORTER_TIMESTAMP_KEY };
    const previous = ["--previous", at("six"), ...roots()];
    expect(run(["refresh", "--out", at("bad"), ...previous], key).stderr).toContain(
      `does not say that ${digest} was withdrawn`,
    );
    // Started over as another publisher, the first bundle says it all the same.
    await writeFile(
      at("trust/published.json"),
      JSON.stringify({ targets: null, withdrawn: [entry] }),
    );
    ok(["sign", at("6"), "--out", at("anew"), ...roots()], signing("next-release"));
    const anew = await decision("anew");
    expect(anew.withdrawn).toMatchObject([entry]);
    expect(anew.releases.get(6)?.digest).toBe(release.digest);
    await record();
  }, 60_000);

  it("signs nothing that was altered on its way", async () => {
    await reviewed(3);
    await writeFile(at("3/importers/charging-irve.mjs"), "reader X");
    const sign = run(["sign", at("3"), "--out", at("bad"), ...roots()], signing());
    expect(sign).toMatchObject({ status: 1 });
    expect(sign.stderr).toContain("is not the bytes the release names");

    await reviewed(4);
    await record();
    ok(["sign", at("4"), "--out", at("four"), ...roots()], signing("next-release"));
    const bundle = await readBundleFile(at("four"));
    const planted = new Map([...bundle.content].map(([digest]) => [digest, Buffer.from("x")]));
    await writeFile(at("planted"), await encodeBundle({ ...bundle, content: planted }));
    await record("four");
    const refresh = ["refresh", "--out", at("bad"), "--previous", at("planted"), ...roots()];
    expect(run(refresh, signing()).stderr).toContain("was altered");
    expect(run(["verify", at("planted"), "--release", at("4"), ...roots()]).status).toBe(1);
  }, 60_000);

  it("takes no root a single holder could sign", () => {
    const { status, stderr } = run([
      ...["create-root", "--publisher", "Example", "--version", "3", "--threshold", "1"],
      ...["--root-key", at("a.pub"), "--release-key", at("release.pub")],
      ...["--timestamp-key", at("timestamp.pub"), "--out", at("weak.json")],
    ]);
    expect(status).toBe(2);
    expect(stderr).toContain("at least two");
  });
});
