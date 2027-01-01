import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testDirectory } from "./test-directory.js";

interface Step {
  name?: string;
  run?: string;
  uses?: string;
}
interface Job {
  environment?: string;
  permissions?: Record<string, string>;
  steps: Step[];
}
const workflow = parse(readFileSync(".github/workflows/importer-release.yml", "utf8")) as {
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const jobs = Object.entries(workflow.jobs);

/** Runs one step as the runner does, with a stand-in for the programs it calls. */
function runStep(
  job: string,
  name: string,
  opts: { env?: Record<string, string>; files?: string[]; program: string; script: string },
) {
  const temp = testDirectory("importer-release-");
  const program = join(temp, opts.program);
  writeFileSync(program, `#!/bin/sh\n${opts.script}\n`);
  chmodSync(program, 0o755);
  for (const file of opts.files ?? []) {
    mkdirSync(dirname(join(temp, file)), { recursive: true });
    writeFileSync(join(temp, file), "");
  }
  const output = join(temp, "output");
  writeFileSync(output, "");
  const step = workflow.jobs[job]?.steps.find((entry) => entry.name === name);
  const result = spawnSync("bash", ["-e", "-c", step?.run ?? "exit 99"], {
    encoding: "utf8",
    env: {
      PATH: `${temp}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: output,
      ROTATED: "",
      ...opts.env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout.replaceAll(temp, "$TEMP"),
    output: readFileSync(output, "utf8"),
  };
}

describe("the importer release workflow", () => {
  it("gives each key to a protected job that cannot write, neither to the branch nor to the record", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    const holders = (key: string) =>
      jobs.filter(([, job]) => JSON.stringify(job).includes(`secrets.${key}`)).map(([id]) => id);
    expect(holders("IMPORTER_RELEASE_KEY")).toEqual(["sign"]);
    expect(holders("IMPORTER_TIMESTAMP_KEY")).toEqual(["sign", "refresh"]);
    expect(workflow.jobs.sign).toMatchObject({ environment: "importer-release" });
    expect(workflow.jobs.sign?.permissions).toBeUndefined();
    expect(workflow.jobs.refresh).toMatchObject({ environment: "importer-timestamp" });
    expect(workflow.jobs.refresh?.permissions).toBeUndefined();
    expect(jobs.filter(([, { permissions }]) => permissions).map(([id]) => id)).toEqual([
      "publish",
    ]);
    expect(JSON.stringify(workflow.jobs.publish)).not.toContain("_KEY");
  });

  it("pins what it uses, and puts no input into a script", () => {
    for (const { uses, run } of jobs.flatMap(([, { steps }]) => steps)) {
      if (uses !== undefined) expect(uses).toMatch(/@[0-9a-f]{40}$/);
      expect(run ?? "").not.toContain("${{");
    }
  });

  it("never takes a failed download for a first publication", () => {
    for (const job of ["review", "sign", "refresh"]) {
      const fetch = (script: string) =>
        runStep(job, "Fetch what is published", { program: "node", script });
      expect(fetch("exit 1").status).not.toBe(0);
      expect(fetch("echo abc")).toMatchObject({ status: 0, output: "commit=abc\n" });
      expect(fetch("exit 0")).toMatchObject({ status: 0, output: "commit=\n" });
    }
  });

  it("has what either job signed verified and published, and a publication put on record", () => {
    const { publish } = workflow.jobs as unknown as Record<string, { needs: string[]; if: string }>;
    expect(publish?.needs).toEqual(["review", "sign", "refresh"]);
    expect(publish?.if).toContain("needs.refresh.result == 'success'");
    const names = workflow.jobs.publish?.steps.flatMap(({ name }) => name ?? []);
    expect(names?.slice(-4)).toEqual([
      "Verify it",
      "Publish it to every server",
      "Keep the release",
      "Say what to record",
    ]);
    const summary = runStep("publish", "Say what to record", {
      env: { GITHUB_STEP_SUMMARY: "/dev/stdout" },
      program: "pnpm",
      script: 'shift 4; echo "$@"',
    });
    expect(summary.stdout).toContain("record $TEMP/bundle/importers.bundle");
    expect(summary.stdout).toContain("services/ingest/trust/published.json");
  });

  it("signs on from what is published, or withdraws from it", () => {
    const sign = (env: Record<string, string>, files: string[] = ["published.bundle"]) =>
      runStep("sign", "Sign", {
        env,
        files,
        program: "pnpm",
        script: `touch "$RUNNER_TEMP/importers.bundle"; shift 5; for arg in "$@"; do printf '[%s]' "$arg"; done`,
      }).stdout;
    const out = "[--out][$TEMP/importers.bundle]";
    const previous = "[--previous][$TEMP/published.bundle]";
    expect(sign({ OPERATION: "publish" }, [])).toBe(`[sign][$TEMP/release]${out}`);
    expect(sign({ OPERATION: "publish", ROTATED: "--rotated" })).toBe(
      `[sign][$TEMP/release]${previous}[--rotated]${out}`,
    );
    expect(sign({ OPERATION: "withdraw", DIGEST: "d", REASON: 'reads "$(id)" wrong' })).toBe(
      `[withdraw][d][--reason][reads "$(id)" wrong]${previous}${out}`,
    );
  });
});

it("qualifies each build before upload and propagates a fixture failure", () => {
  const step = "Qualify the built release";
  const steps = workflow.jobs.build!.steps;
  expect(steps.findIndex((s) => s.name === step)).toBeGreaterThan(
    steps.findIndex((s) => s.name === "Build the release"),
  );
  expect(steps.findIndex((s) => s.name === step)).toBeLessThan(
    steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact")),
  );
  const result = runStep("build", step, {
    program: "pnpm",
    script: 'echo "$OPENCONDITIONS_QUALIFY_RELEASE $*"; exit 7',
  });
  expect(result.stdout).toContain(
    "$TEMP/release exec vitest run --project unit --maxWorkers=1 services/ingest/src/__tests__/slot-ledger.test.ts",
  );
  expect(result.status).toBe(7);
});

it("reruns each supported archive on a patch and stops on a failed qualification", () => {
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as { jobs: { native: Job } };
  const script = ci.jobs.native.steps.find((s) => s.name === "Qualify supported importer pins")!
    .run!;
  const temp = testDirectory("importer-pins-");
  const run = (fail: string) =>
    spawnSync(
      "bash",
      [
        "-ec",
        `
   jq() { printf '8\\n10\\n11\\n'; }
   gh() { echo "$1 $2 $3"; }
   pnpm() { echo "$OPENCONDITIONS_QUALIFY_PIN $*"; [ "$OPENCONDITIONS_QUALIFY_PIN" != "$FAIL" ]; }
   ${script}`,
      ],
      { env: { PATH: process.env.PATH, RUNNER_TEMP: temp, FAIL: fail }, encoding: "utf8" },
    );
  expect(run("10").status).not.toBe(0);
  expect(run("10").stdout).not.toContain("importers-11");
  const all = run("");
  expect(all.status).toBe(0);
  for (const sequence of [8, 10, 11]) {
    expect(all.stdout).toContain(`release download importers-${sequence}`);
    expect(all.stdout).toContain(
      `${sequence} exec vitest run --project unit --maxWorkers=1 services/ingest/src/__tests__/slot-ledger.test.ts`,
    );
  }
});

it("binds the approval to the observed predecessor, including the empty first one", () => {
  const check = (before: string, current: string) =>
    runStep("sign", "Hold it to what was reviewed", {
      program: "sha256sum",
      script: "exit 0",
      env: { BEFORE: before, CURRENT: current },
    }).status;
  expect(check("", "")).toBe(0);
  expect(check("a", "a")).toBe(0);
  expect(check("", "b")).not.toBe(0);
  expect(check("a", "")).not.toBe(0);
  expect(check("a", "b")).not.toBe(0);
});

it("checks the exact signed file again before any publication", () => {
  const digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const verify = (hash: string) =>
    runStep("publish", "Verify it", {
      program: "pnpm",
      script: "exit 0",
      files: ["bundle/importers.bundle"],
      env: { SIGNED: hash },
    }).status;
  expect(verify(digest)).toBe(0);
  expect(verify("b".repeat(64))).not.toBe(0);
});
