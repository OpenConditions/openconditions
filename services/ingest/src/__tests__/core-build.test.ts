import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fingerprint } from "../authority/build.js";

it("records changed Core chunks even for equal versions, independent of paths and the reader release", async () => {
  const first = await mkdtemp(join(tmpdir(), "oc-build-"));
  const second = await mkdtemp(join(tmpdir(), "oc-build-"));
  try {
    await writeFile(join(first, "index.js"), "entry");
    await writeFile(join(first, "chunk.js"), "original");
    await writeFile(join(second, "chunk.js"), "original");
    await writeFile(join(second, "index.js"), "entry");
    await writeFile(join(second, "release.json"), "different");
    await writeFile(join(second, "index.js.map"), "map");
    const recorded = fingerprint(first);
    expect(recorded).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint(second)).toBe(recorded);
    await writeFile(join(second, "chunk.js"), "changed");
    expect(fingerprint(second)).not.toBe(recorded);
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});
