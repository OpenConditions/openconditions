import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/atlas-refresh.yml", "utf8"));
const steps = workflow.jobs.refresh.steps;
const guard = steps.find((step: { env?: { OLD_WZDX?: string } }) => step.env?.OLD_WZDX);

it.each([
  [31, 21, 336, 236, "WZDx dropped >30%"],
  [31, 22, 336, 235, "Autobahn dropped >30%"],
  [30, 21, 340, 238, "Feed counts healthy."],
  [0, 9, 0, 100, "below floor 10"],
  [0, 10, 0, 99, "below floor 100"],
] as const)(
  "checks atlas counts %i to %i and %i to %i before opening a PR",
  (oldWzdx, wzdx, oldAutobahn, autobahn, expected) => {
    const cwd = mkdtempSync(join(tmpdir(), "atlas-guard-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "atlas"));
    const children = (prefix: string, length: number) =>
      Array.from({ length }, (_, i) => ({ id: prefix + i, parentSourceId: "parent" }));
    const feeds = [
      ...children("us-wzdx-", wzdx),
      ...children("de-autobahn-", autobahn),
      { id: "us-wzdx-parent" },
      { id: "de-autobahn-parent" },
    ];
    writeFileSync(join(cwd, "atlas/roads.json"), JSON.stringify({ feeds }));
    expect(steps.indexOf(guard)).toBeLessThan(
      steps.findIndex((step: { id: string }) => step.id === "cpr"),
    );
    const result = spawnSync("bash", ["-e", "-c", guard.run], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, OLD_WZDX: String(oldWzdx), OLD_AUTOBAHN: String(oldAutobahn) },
    });
    expect(result.stdout).toContain(expected);
    expect(result.status, result.stderr).toBe(expected === "Feed counts healthy." ? 0 : 1);
  },
);
