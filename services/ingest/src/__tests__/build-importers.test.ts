import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ArtifactIndex, artifactIndexSchema } from "@openconditions/importer-contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildImporters, entryOf, writeArtifact } from "../../tools/build-importers.js";
import { ARTIFACT_INDEX } from "../importers/artifacts.js";
import { AUXILIARY, SLOTS } from "../importers/registry.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

let directory: string;
let index: ArtifactIndex;
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "build-importers-"));
  index = await buildImporters(directory);
}, 120_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("the importer build", { timeout: 60_000 }, () => {
  it("writes one file for each family, named with its bytes in the index", () => {
    const written = JSON.parse(readFileSync(join(directory, ARTIFACT_INDEX), "utf8"));
    expect(artifactIndexSchema.parse(written)).toEqual(index);
    expect(readdirSync(directory).sort()).toEqual(
      [ARTIFACT_INDEX, ...index.artifacts.map(({ file }) => file)].sort(),
    );
    for (const { file, digest, bytes } of index.artifacts) {
      const data = readFileSync(join(directory, file));
      expect([file, data.length, sha256(data)]).toEqual([file, bytes, digest]);
    }
  });

  it("puts every slot that decodes anything, and every auxiliary operation, in exactly one of them", () => {
    const served = index.artifacts.flatMap(({ slots }) => slots.map(({ slot }) => slot));
    const declared = [...SLOTS].filter(([, { modes }]) => modes.length > 0).map(([key]) => key);
    expect(served.sort()).toEqual(declared.sort());
    const auxiliary = index.artifacts.flatMap((artifact) => artifact.auxiliary ?? []);
    expect(auxiliary.sort()).toEqual([...AUXILIARY.values()].sort());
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
