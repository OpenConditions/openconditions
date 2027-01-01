import { expect, it } from "vitest";
import { ReferenceCache } from "../reference-cache.js";

const table = (importer: string, bytes = 8) => ({
  data: Buffer.alloc(bytes),
  importer,
  digest: importer,
});

it("retains one copy per representation up to the byte ceiling and only while in use", () => {
  const cache = new ReferenceCache(16);
  const a = cache.begin("a", "sites");
  a.lookup("shared");
  a.store(table("shared"), 0);
  const b = cache.begin("b", "sites");
  expect(b.lookup("shared")).toBeDefined();
  const c = cache.begin("c", "sites");
  c.lookup("other");
  c.store(table("other"), 0);
  cache.forget("a");
  expect(b.lookup("shared")).toBeDefined();
  const d = cache.begin("d", "sites");
  d.lookup("third");
  d.store(table("third"), 0);
  expect(c.lookup("other")).toBeUndefined();
  expect(b.lookup("shared")).toBeDefined();
  cache.forget("b");
  expect(cache.begin("another", "sites").lookup("shared")).toBeUndefined();
  d.lookup("oversized");
  d.store(table("oversized", 17), 0);
  expect(d.lookup("oversized")).toBeUndefined();
});

it("releases the previous reader's table on replacement, even with ample room", () => {
  const cache = new ReferenceCache(1024);
  for (let n = 0; n < 50; n++) {
    const next = cache.begin("feed", "sites");
    next.lookup(String(n));
    next.store(table(String(n)), n);
    expect(cache.begin("probe", "sites").lookup(String(n - 1))).toBeUndefined();
  }
  const pending = cache.begin("feed", "sites");
  cache.forget("feed");
  pending.store(table("49"), 55);
  expect(cache.begin("probe", "sites").lookup("49")).toBeUndefined();
});
