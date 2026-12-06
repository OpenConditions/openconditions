import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acceptanceBanner, collectNotices, noticeBanner } from "../build.mjs";

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakePackage(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-notices-"));
  temporary.push(dir);
  const pkg = join(dir, "node_modules", "fake");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "fake", version: "1.2.3", license: "MIT" }),
  );
  writeFileSync(join(pkg, "dist", "index.js"), "export const x = 1;\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(pkg, name), text);
  return dir;
}

describe("acceptance bundle notices", () => {
  it("names every bundled package of the real workspace with its licence", async () => {
    const banner = await acceptanceBanner();
    expect(banner.startsWith("/*!\n * SPDX-License-Identifier: AGPL-3.0-or-later\n")).toBe(true);
    expect(banner.endsWith("*/")).toBe(true);
    expect(banner).toMatch(/\n \* js-yaml 5\.\d+\.\d+ \(MIT\)\n/);
    expect(banner).toMatch(/\n \* canonicalize \d+\.\d+\.\d+ \(Apache-2\.0\)\n/);
    expect(banner).toMatch(/\n \* @openconditions\/contrib-client \d+\.\d+\.\d+ \(Apache-2\.0\)\n/);
    expect(banner).toContain("Permission is hereby granted, free of charge");
    expect(banner).toContain("Apache License");
    expect(banner.slice(3, -2)).not.toContain("*/");
  });

  it("refuses a bundled package without licence text", () => {
    const dir = fakePackage({});
    expect(() => collectNotices(["node_modules/fake/dist/index.js"], dir)).toThrow(
      /fake 1\.2\.3 ships no licence text/,
    );
  });

  it("carries a package's licence and notice text without closing the comment", () => {
    const dir = fakePackage({ LICENSE: "MIT text */ end", NOTICE: "Notice text" });
    const notices = collectNotices(["node_modules/fake/dist/index.js"], dir);
    expect(notices).toEqual([
      { name: "fake", version: "1.2.3", license: "MIT", texts: ["MIT text */ end", "Notice text"] },
    ]);
    const banner = noticeBanner(notices);
    expect(banner.slice(3, -2)).not.toContain("*/");
    expect(banner).toContain("MIT text * / end");
    expect(banner).toContain("Notice text");
  });
});
