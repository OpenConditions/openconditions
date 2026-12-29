import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "./docker-context-fixtures.js";
import { pythonTest } from "./product-python.js";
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
          x.path.startsWith("deploy/compose/") ||
          x.path === "extension.json" ||
          /^services\/[^/]+\/service.json$/.test(x.path),
      ),
    ).toBe(false);
  }
  expect(readFileSync(join(f.repo, "package.json"))).toEqual(source);
  // check() commits the owned preparation; comparison itself leaves a clean index/worktree.
  expect(run(f.repo, "git", ["status", "--porcelain"])).toBe("");
  expect(r.indexAfter).toEqual(r.indexBefore);
}, 180000);

pythonTest(
  "discovers owning identities and gives a simple explicit publication action",
  "test_product_flow.py",
  { timeout: 180_000 },
);

pythonTest(
  "executes owned PostgreSQL recovery and native rehearsal refusal controls",
  "test_product_rehearsal.py",
);

pythonTest(
  "publishes exact bytes through owned HTTP/Git/OCI and stops conflicts",
  "test_product_publication.py",
);

pythonTest(
  "qualifies only read-only A/B authorities through actual HTTP, archives, Git, Node and BuildKit",
  "test_product_qualification.py",
  { allowBytecode: true },
);
