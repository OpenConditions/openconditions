import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testDirectory } from "./test-directory.js";

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
}
interface Job {
  "runs-on"?: string;
  needs?: string | string[];
  if?: string;
  strategy?: { matrix: Record<string, string[]> };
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
  opts: {
    env?: Record<string, string>;
    files?: string[];
    program: string | string[];
    script: string;
  },
) {
  const temp = testDirectory("importer-release-");
  for (const name of [opts.program].flat()) {
    writeFileSync(join(temp, name), `#!/bin/sh\n${opts.script}\n`, { mode: 0o755 });
  }
  for (const file of opts.files ?? []) {
    mkdirSync(dirname(join(temp, file)), { recursive: true });
    writeFileSync(join(temp, file), "");
  }
  const output = join(temp, "output");
  const summary = join(temp, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const step = workflow.jobs[job]?.steps.find((entry) => entry.name === name);
  const result = spawnSync("bash", ["-e", "-c", step?.run ?? "exit 99"], {
    encoding: "utf8",
    env: {
      PATH: `${temp}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ROTATED: "",
      ...opts.env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout.replaceAll(temp, "$TEMP"),
    output: readFileSync(output, "utf8").replaceAll(temp, "$TEMP"),
    summary: readFileSync(summary, "utf8"),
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
    const record = (script: string) =>
      runStep("publish", "Say what to record", { program: "pnpm", script });
    const result = record(`shift 4
      echo "$@" > "$GITHUB_OUTPUT"
      echo '{"targets":null,"withdrawn":[]}'`);
    expect(result.status).toBe(0);
    expect(result.output).toBe("importer-release record $TEMP/bundle/importers.bundle\n");
    expect(result.summary).toContain("services/ingest/trust/published.json");
    expect(result.summary).toContain('{"targets":null,"withdrawn":[]}');
    expect(record("exit 7")).toMatchObject({ status: 7, summary: "" });
  });

  it("passes the exact predecessor and tags only a numbered publication", () => {
    const publish = (replaces: string, sequence: string) =>
      runStep("publish", "Publish it to every server", {
        env: { REPLACES: replaces, SEQUENCE: sequence, GITHUB_SHA: "reviewed" },
        program: ["gh", "node"],
        script: 'printf "[%s]" "$@"',
      });
    const push =
      "[auth][setup-git][scripts/importer-branch.mjs][push][$TEMP/bundle/importers.bundle]";
    expect(publish("", "1")).toMatchObject({ status: 0, stdout: `${push}[][1][reviewed]` });
    expect(publish("prior", "2")).toMatchObject({
      status: 0,
      stdout: `${push}[prior][2][reviewed]`,
    });
    expect(publish("prior", "")).toMatchObject({ status: 0, stdout: `${push}[prior]` });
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
  const run = (fail: string) => {
    const temp = testDirectory("importer-pins-");
    const env = {
      PATH: process.env.PATH,
      RUNNER_TEMP: temp,
      FAIL: fail,
      HOME: temp,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: temp, env });
    git("init", "-q");
    mkdirSync(join(temp, "scripts"));
    copyFileSync("scripts/importer-fixtures.sh", join(temp, "scripts/importer-fixtures.sh"));
    for (const sequence of [8, 10, 11]) {
      for (const path of [
        "services/ingest/src/__tests__/ledger/ledger.ts",
        "packages/roads/src/__tests__/fixtures/fixture.json",
      ]) {
        mkdirSync(join(temp, dirname(path)), { recursive: true });
        writeFileSync(join(temp, path), String(sequence));
      }
      git("add", "services", "packages");
      git(
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=test@example.test",
        "commit",
        "-qm",
        String(sequence),
      );
      git("tag", `importers-${sequence}`);
    }
    return spawnSync(
      "bash",
      [
        "-ec",
        `
   jq() { printf '8\\n10\\n11\\n'; }
   gh() { echo "$1 $2 $3"; }
   pnpm() {
     echo "$OPENCONDITIONS_QUALIFY_PIN $*"
     local fixtures="$OPENCONDITIONS_QUALIFY_FIXTURES"
     test "$(cat "$fixtures/revision")" = "$(git rev-parse "importers-$OPENCONDITIONS_QUALIFY_PIN")"
     test "$(cat "$fixtures/services/ingest/src/__tests__/ledger/ledger.ts")" = "$OPENCONDITIONS_QUALIFY_PIN"
     test "$(cat "$fixtures/packages/roads/src/__tests__/fixtures/fixture.json")" = "$OPENCONDITIONS_QUALIFY_PIN"
     [ "$OPENCONDITIONS_QUALIFY_PIN" != "$FAIL" ]
   }
   ${script}`,
      ],
      { cwd: temp, env, encoding: "utf8" },
    );
  };
  const failed = run("10");
  expect(failed.status).not.toBe(0);
  expect(failed.stdout).toContain("release download importers-10");
  expect(failed.stdout).not.toContain("importers-11");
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

it("compares independent x64 builds, then gates signing on the same release running on both CPUs of a pinned host", () => {
  const { build, review, qualify, sign } = workflow.jobs;
  expect(build?.["runs-on"]).toBe("ubuntu-24.04");
  expect(build?.strategy?.matrix.copy).toEqual(["first", "second"]);
  expect(review?.needs).toBe("build");
  expect(qualify?.needs).toBe("review");
  expect(qualify?.strategy?.matrix.cpu).toEqual(["x64", "arm64"]);
  expect(qualify?.["runs-on"]).toContain("ubuntu-24.04-arm");
  expect(
    qualify?.steps.find((s) => s.uses?.startsWith("actions/download-artifact"))?.with?.name,
  ).toBe("release-first");
  expect(qualify?.steps.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.ref).toBe(
    `\${{ needs.review.outputs.host }}`,
  );
  expect(sign?.needs).toContain("qualify");
  expect(sign?.if).toContain("needs.qualify.result == 'success'");
  const run = (digest: string) =>
    runStep("qualify", "Exercise the reviewed bytes", {
      program: "pnpm",
      script: 'echo "$OPENCONDITIONS_QUALIFY_RELEASE $OPENCONDITIONS_QUALIFY_FIXTURES"; exit 7',
      files: ["release/release.json", "release/importers/reader.linux-x64-static"],
      env: { REVIEWED: digest },
    });
  const result = run("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(result.stdout).toContain("$TEMP/release $TEMP/fixtures");
  expect(result.status).toBe(7);
  expect(run("b".repeat(64)).stdout).not.toContain("$TEMP/release $TEMP/fixtures");
});

it("resolves the selected product tag to its immutable ancestor before running any host code", () => {
  const cwd = testDirectory("importer-host-");
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_OUTPUT: "output",
    GITHUB_STEP_SUMMARY: "summary",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = () =>
    git(
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qm",
      "Source",
      "--allow-empty",
    );
  git("init", "-q");
  commit();
  const tagged = git("rev-parse", "HEAD");
  git("tag", "v1.2.3");
  commit();
  const script = workflow.jobs.review!.steps.find(({ name }) => name === "Pin the released Core")!
    .run!;
  const run = (product: string) =>
    spawnSync("bash", ["-ec", script], { cwd, env: { ...env, PRODUCT: product } });
  for (const ref of ["", "HEAD", "main", tagged, "v1.2.4"]) expect(run(ref).status).not.toBe(0);
  expect(run("v1.2.3").status).toBe(0);
  expect(readFileSync(join(cwd, "output"), "utf8")).toBe(`commit=${tagged}\n`);
});

it("reports both builds by target and stops on changed native bytes even with the same manifest", () => {
  const cwd = testDirectory("importer-agree-");
  const summary = join(cwd, "summary");
  const env = { PATH: process.env.PATH, RUNNER_TEMP: cwd, GITHUB_STEP_SUMMARY: summary };
  const script = workflow.jobs.review!.steps.find(({ name }) => name === "Compare the two builds")!
    .run!;
  for (const build of ["first", "second"]) {
    mkdirSync(join(cwd, build, "importers"), { recursive: true });
    writeFileSync(join(cwd, build, "release.json"), "same");
    writeFileSync(join(cwd, build, "importers", "reader.linux-x64-static"), "other target");
    writeFileSync(join(cwd, build, "importers", "reader.linux-arm64-static"), "agreed");
  }
  const run = () => spawnSync("bash", ["-ec", script], { cwd, env });
  expect(run().status).toBe(0);
  const report = readFileSync(summary, "utf8");
  for (const name of [
    "release.json",
    "importers/reader.linux-arm64-static",
    "importers/reader.linux-x64-static",
  ]) {
    const hashes = report.split("\n").filter((line) => line.endsWith(`/${name}`));
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).toContain(`first/${name}`);
    expect(hashes[1]).toBe(hashes[0]?.replace("first/", "second/"));
  }
  writeFileSync(join(cwd, "second", "importers", "reader.linux-arm64-static"), "another CPU");
  expect(run().status).not.toBe(0);
});
