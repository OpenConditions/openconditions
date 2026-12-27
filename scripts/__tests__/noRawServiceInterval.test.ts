import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PLUGIN = join(ROOT, "scripts/biome-plugins/noRawServiceInterval.grit");
const BIOME = join(ROOT, "node_modules/.bin/biome");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lintFixture(source: string): { ok: boolean; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "oc-grit-interval-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "biome.json"),
    JSON.stringify({
      plugins: [PLUGIN],
      linter: { enabled: true, rules: { recommended: false } },
    }),
  );
  const file = join(dir, "service.ts");
  writeFileSync(file, source);
  try {
    const out = execFileSync(BIOME, ["lint", "--config-path", dir, file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: out };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${err.stdout ?? ""}\n${err.stderr ?? ""}` };
  }
}

describe("noRawServiceInterval.grit", () => {
  it("flags raw setInterval and globalThis.setInterval with ManagedScheduler guidance", () => {
    const direct = lintFixture("const t = setInterval(() => {}, 1000);\nexport { t };\n");
    expect(direct.ok).toBe(false);
    expect(direct.output).toContain("ManagedScheduler");

    const globalCall = lintFixture(
      "const t = globalThis.setInterval(() => {}, 1000);\nexport { t };\n",
    );
    expect(globalCall.ok).toBe(false);
    expect(globalCall.output).toContain("ManagedScheduler");
  });

  it("allows ManagedScheduler.every() and ordinary setTimeout()", () => {
    const clean = lintFixture(
      [
        "import { createManagedScheduler } from '@openconditions/core/server';",
        "const scheduler = createManagedScheduler();",
        "scheduler.every('poll', 1000, () => {});",
        "const once = setTimeout(() => {}, 1000);",
        "export { scheduler, once };",
      ].join("\n"),
    );
    expect(clean.ok).toBe(true);
  });
});
