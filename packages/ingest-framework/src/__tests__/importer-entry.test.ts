import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const SRC = fileURLToPath(new URL("../", import.meta.url));

/** Every module the entry loads at run time, and the packages it names. */
function closure(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(join(SRC, file), "utf8");
    for (const [, clause = "", specifier = ""] of source.matchAll(
      /^(?:import|export)\s+([^;]*?)\s*from\s+"([^"]+)";/gms,
    )) {
      if (clause.startsWith("type ")) continue;
      if (specifier.startsWith(".")) visit(join(dirname(file), specifier.replace(/\.js$/, ".ts")));
      else packages.add(specifier);
    }
  };
  visit(entry);
  return { files: [...files], packages: [...packages].sort() };
}

test("the importer entry reaches no transport, file system or credential store", () => {
  const { files, packages } = closure("importer.ts");
  expect(files.length).toBeGreaterThan(20);
  expect(packages).toEqual([
    "@openconditions/core/credentials",
    "@openconditions/importer-contract",
    "@openconditions/model",
    "node:crypto",
    "node:util",
    "node:zlib",
    "proj4",
    "zod",
  ]);
  expect(files.filter((f) => /egress|fetch|auth|payload|pun\.ts|download/.test(f))).toEqual([]);
});
