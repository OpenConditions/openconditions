import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImporterArtifact } from "@openconditions/importer-contract";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type BuiltImporters,
  buildImporters,
  buildLaunchers,
  builtLaunchers,
  checkExecutable,
  entryOf,
  writeArtifact,
} from "../../tools/build-importers.js";
import { HOST_PLATFORM, verifyFile } from "../importers/artifacts.js";
import { LAUNCHERS } from "../importers/confine.js";
import { AUXILIARY, SLOTS } from "../importers/registry.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

let directory: string;
let index: BuiltImporters;
let native: Extract<ImporterArtifact, { target: "native" }>[];
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "build-importers-"));
  index = await buildImporters(directory);
  native = index.artifacts.filter((artifact) => artifact.target === "native");
}, 120_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("the importer build", { timeout: 60_000 }, () => {
  it("writes one file for each family, named with its bytes", () => {
    expect(readdirSync(directory).sort()).toEqual(index.artifacts.map(({ file }) => file).sort());
    for (const { file, digest, bytes } of index.artifacts) {
      const data = readFileSync(join(directory, file));
      expect([file, data.length, sha256(data)]).toEqual([file, bytes, digest]);
    }
  });

  it("brings the licence of every dependency its files carry", () => {
    const text = index.notices.get("importers.txt")!.toString("utf8");
    for (const name of ["zod", "saxes", "fast-xml-parser"]) {
      expect(text).toMatch(new RegExp(`^${name} \\d+\\.\\d+\\.\\d+ \\(.+\\)$`, "m"));
    }
    // What is linked into a native reader comes with its licences as well.
    expect(index.notices.has("native-notices.txt")).toBe(native.length > 0);
  });

  it("puts every slot that decodes anything, and every auxiliary operation, in exactly one of them", () => {
    const served = index.artifacts
      .filter(({ target }) => target === "node")
      .flatMap(({ slots }) => slots.map(({ slot }) => slot));
    const declared = (target?: "native") =>
      [...SLOTS].filter(([, slot]) => slot.modes.length > 0 && slot.target === target);
    expect(served.sort()).toEqual(
      declared()
        .map(([key]) => key)
        .sort(),
    );
    const auxiliary = index.artifacts.flatMap((artifact) =>
      "auxiliary" in artifact ? (artifact.auxiliary ?? []) : [],
    );
    expect(auxiliary.sort()).toEqual([...AUXILIARY.values()].sort());
    // A native family is there once for each platform it was built for, or not at all.
    const platforms = new Set(native.map(({ platform }) => platform));
    const expected = declared("native").flatMap(([key]) => [...platforms].map((p) => [key, p]));
    const built = native.flatMap(({ platform, slots }) =>
      slots.map(({ slot }) => [slot, platform]),
    );
    expect(built.sort()).toEqual(expected.sort());
    if (process.env["OPENCONDITIONS_NATIVE_IMPORTERS"] === "required") {
      expect(platforms).toContain(HOST_PLATFORM);
    }
  });

  it("takes a native reader only as a static executable of its platform", () => {
    /** The header of a 64-bit executable with one program header of the given kind. */
    const executable = (machine: number, kind: number) => {
      const bytes = Buffer.alloc(120);
      bytes.write("\x7fELF\x02\x01", "latin1");
      bytes.writeUInt16LE(machine, 18);
      bytes.writeBigUInt64LE(64n, 32);
      bytes.writeUInt16LE(56, 54);
      bytes.writeUInt16LE(1, 56);
      bytes.writeUInt32LE(kind, 64);
      return bytes;
    };
    const [arm64, x64] = [0xb7, 0x3e];
    expect(() => checkExecutable(executable(arm64, 1), "linux-arm64-static")).not.toThrow();
    expect(() => checkExecutable(executable(x64, 1), "linux-x64-static")).not.toThrow();
    expect(() => checkExecutable(executable(x64, 1), "linux-arm64-static")).toThrow(/another CPU/);
    expect(() => checkExecutable(executable(arm64, 3), "linux-arm64-static")).toThrow(/not static/);
    expect(() => checkExecutable(Buffer.from("#!/bin/sh"), "linux-x64-static")).toThrow(
      /no 64-bit executable/,
    );
  });

  it("names the vendored data inside each file by its own digest", () => {
    const vendored = index.artifacts.flatMap(({ data }) => data);
    expect(vendored.length).toBeGreaterThan(0);
    for (const { path, digest, bytes } of vendored) {
      const data = readFileSync(join(REPO, path));
      expect([path, data.length, sha256(data)]).toEqual([path, bytes, digest]);
    }
  });

  it("makes the same bytes of the same sources, wherever they go", async () => {
    const waits = index.artifacts.find(({ family }) => family === "border/waits")!;
    const again = await writeArtifact({
      family: "border/waits",
      entry: entryOf(join(REPO, "packages/border/src/importers/waits.ts")),
      directory: join(directory, "elsewhere"),
      name: (digest) => `${digest}.mjs`,
      slots: waits.slots,
    });
    expect(again.digest).toBe(waits.digest);
    // No path of the machine that built it is in the file.
    expect(readFileSync(again.path, "utf8")).not.toContain(REPO);
  });

  it.each([
    [
      "a builtin that reaches the network",
      'import net from "node:net";\nnet.connect(1);',
      /imports the builtin net/,
    ],
    ["a package that is not there", 'import x from "no-such-package";\nx();', /no-such-package/],
    [
      "the store",
      `import * as storage from ${JSON.stringify(join(REPO, "packages/storage/src/pause.ts"))};\nconsole.log(storage);`,
      /: (?:carries|imports) /,
    ],
  ])("refuses a reader that loads %s", async (_what, entry, reason) => {
    await expect(
      writeArtifact({
        family: "border/waits",
        entry,
        directory,
        name: () => "refused.mjs",
        slots: [],
      }),
    ).rejects.toThrow(reason);
    expect(readdirSync(directory)).not.toContain("refused.mjs");
  });
});

describe("the launchers of an image", () => {
  const into = () => {
    const at = mkdtempSync(join(tmpdir(), "build-launchers-"));
    onTestFinished(() => rmSync(at, { recursive: true, force: true }));
    return at;
  };

  it("lie apart from the release, each listed by its bytes", async () => {
    const at = into();
    vi.stubEnv("OPENCONDITIONS_NATIVE_IMPORTERS", "");
    onTestFinished(() => void vi.unstubAllEnvs());
    await buildLaunchers(at);
    const built = (await builtLaunchers()).map(({ path: _, ...launcher }) => launcher);
    expect(JSON.parse(readFileSync(join(at, LAUNCHERS), "utf8"))).toEqual(built);
    expect(readdirSync(at).sort()).toEqual([...built.map(({ file }) => file), LAUNCHERS].sort());
    for (const launcher of built)
      await verifyFile("it", { ...launcher, path: join(at, launcher.file) });
    // A release names every file of its own, and none of these.
    expect(index.artifacts.map(({ file }) => file).filter((f) => f.startsWith("confine"))).toEqual(
      [],
    );
  });

  it("start nothing once a byte of them is another", async () => {
    const path = join(into(), "confine");
    writeFileSync(path, "launcher");
    const named = { path, file: "confine", digest: sha256(Buffer.from("launcher")), bytes: 8 };
    await expect(verifyFile("the launcher", named)).resolves.toBeUndefined();
    writeFileSync(path, "Launcher");
    await expect(verifyFile("the launcher", named)).rejects.toThrow(
      "the launcher is not the bytes it is listed by",
    );
    rmSync(path);
    await expect(verifyFile("the launcher", named)).rejects.toThrow("has no file confine");
  });
});
