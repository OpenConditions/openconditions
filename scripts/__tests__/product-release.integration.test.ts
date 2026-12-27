import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { run } from "./docker-context-fixtures.js";
import { setupRelease } from "./product-release-fixtures.js";

it("accepts metadata-only preparation with all four actual BuildKit exports and preserves Git/index/source", () => {
  const f = setupRelease(true),
    source = readFileSync(join(f.repo, "package.json"));
  const r = f.check(true);
  expect(r.status, r.stderr).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.contexts.equal).toBe(true);
  expect(d.contexts.images).toHaveLength(4);
  for (const image of d.contexts.images) {
    expect(image.a.inventorySha256).toBe(image.b.inventorySha256);
    expect(image.a.inventory.length).toBeGreaterThan(5);
    expect(
      image.a.inventory.some(
        (x: { path: string }) =>
          x.path === "extension.json" || /^services\/[^/]+\/service.json$/.test(x.path),
      ),
    ).toBe(false);
  }
  expect(readFileSync(join(f.repo, "package.json"))).toEqual(source);
  // check() commits the owned preparation; comparison itself leaves a clean index/worktree.
  expect(run(f.repo, "git", ["status", "--porcelain"])).toBe("");
  expect(r.indexAfter).toEqual(r.indexBefore);
}, 180000);

it("discovers owning identities and gives a simple explicit publication action", () => {
  const p = spawnSync(
    "python3",
    ["-B", fileURLToPath(new URL("test_product_flow.py", import.meta.url))],
    { encoding: "utf8", timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(p.status, p.stdout + p.stderr).toBe(0);
}, 185000);

it("executes owned PostgreSQL recovery and native rehearsal refusal controls", () => {
  const p = spawnSync(
    "python3",
    ["-B", fileURLToPath(new URL("test_product_rehearsal.py", import.meta.url))],
    { encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(p.status, p.stdout + p.stderr).toBe(0);
}, 245000);

it("publishes exact bytes through owned HTTP/Git/OCI and stops conflicts", () => {
  const p = spawnSync(
    "python3",
    ["-B", fileURLToPath(new URL("test_product_publication.py", import.meta.url))],
    { encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(p.status, p.stdout + p.stderr).toBe(0);
}, 245000);

it("qualifies only read-only A/B authorities through actual HTTP, archives, Git, Node and BuildKit", () => {
  const r = spawnSync(
    "python3",
    [fileURLToPath(new URL("test_product_qualification.py", import.meta.url))],
    { encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(r.status, r.stdout + r.stderr).toBe(0);
}, 245000);
