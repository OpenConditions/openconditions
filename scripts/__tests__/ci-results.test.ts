import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import config from "../../vitest.config.js";
import { coverage } from "../reconcile-main-validation.mjs";

const jobs = {
  source: { result: "success" },
  ci: { result: "success" },
  tests: { result: "success" },
  "python-ci": { result: "success" },
  interop: { result: "success" },
  native: { result: "success" },
  "native-reproducible": { result: "success" },
  images: { result: "success" },
  integrations: { result: "success" },
  "production-audit": { result: "success" },
};
const queue = {
  GITHUB_EVENT_NAME: "merge_group",
  GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1-test",
  CI_BASE_SHA: "b".repeat(40),
  CI_HEAD_SHA: "a".repeat(40),
};
function run(
  mode = "results",
  changes: Record<string, string | undefined> = {},
  needs: unknown = jobs,
) {
  return spawnSync(process.execPath, ["scripts/check-ci-results.ts", mode], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/1/merge",
      GITHUB_SHA: "a".repeat(40),
      EXPECTED_MAIN_SHA: "",
      CI_NEEDS: JSON.stringify(needs),
      ...changes,
    },
  });
}

describe("required CI command", () => {
  it("requires complete coverage on the queue commit before reporting success", () => {
    expect(run("source", queue).status).toBe(0);
    expect(run("results", queue).status).toBe(0);
    for (const name of Object.keys(jobs)) {
      expect(run("results", queue, { ...jobs, [name]: { result: "skipped" } }).status).toBe(1);
    }
  });
  it.each([
    { CI_BASE_SHA: "" },
    { CI_BASE_SHA: "main" },
    { CI_BASE_SHA: queue.CI_HEAD_SHA },
    { CI_HEAD_SHA: "" },
    { CI_HEAD_SHA: "c".repeat(40) },
  ])("rejects a missing or inconsistent merge group source before install: %j", (changes) => {
    expect(run("source", { ...queue, ...changes }).status).toBe(1);
  });
  it.each(["pull_request", "push", "workflow_dispatch"])(
    "accepts complete successful %s coverage",
    (event) => {
      expect(run("results", { GITHUB_EVENT_NAME: event }).status).toBe(0);
    },
  );
  it.each(["failure", "cancelled", "skipped", "unknown", ""])(
    "blocks %s in any required job",
    (result) => {
      for (const name of Object.keys(jobs)) {
        expect(run("results", {}, { ...jobs, [name]: { result } }).status).toBe(1);
      }
    },
  );
  it("rejects missing and unexpected jobs, malformed input and unsupported events", () => {
    const { interop: _interop, ...missing } = jobs;
    for (const needs of [missing, { ...jobs, surprise: { result: "success" } }, null, []])
      expect(run("results", {}, needs).status).toBe(1);
    expect(run("results", { CI_NEEDS: "not JSON" }).status).toBe(1);
    expect(run("results", { GITHUB_EVENT_NAME: "workflow_run" }).status).toBe(1);
  });
  it("requires the integration archives job", () => {
    const { integrations: _integrations, ...without } = jobs;
    const result = run("results", { GITHUB_EVENT_NAME: "push" }, without);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing or unexpected CI job");
  });
  it("lets the workflow's aggregates wait for exactly the jobs the command checks", () => {
    const w = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    expect([...w.jobs["required-ci"].needs].sort()).toEqual(Object.keys(jobs).sort());
    expect([...w.jobs["full-main-qualification"].needs].sort()).toEqual(
      [...Object.keys(jobs), "required-ci"].sort(),
    );
    const archives = w.jobs.integrations;
    expect(archives).toMatchObject({
      name: "integration archives",
      needs: "source",
      if: "github.event_name != 'schedule'",
      "timeout-minutes": 30,
    });
    const steps: { run?: string; if?: string }[] = archives.steps;
    const runs = steps.map((step) => step.run);
    const acquire = runs.indexOf(
      'node scripts/acquire-product-tools.mjs "$RUNNER_TEMP/openmapx-tools"',
    );
    const verify = runs.indexOf(
      'node scripts/acquire-product-tools.mjs --verify "$RUNNER_TEMP/openmapx-tools"',
    );
    expect(acquire).toBeGreaterThanOrEqual(0);
    expect(steps[acquire]?.if).toBe("steps.openmapx-tools.outputs.cache-hit != 'true'");
    expect(verify).toBeGreaterThan(acquire);
    expect(steps[verify]?.if).toBeUndefined();
    expect(runs.indexOf("pnpm integrations:install")).toBeGreaterThan(verify);
    for (const command of [
      "pnpm integrations:check",
      "pnpm integrations:build",
      "node scripts/write-archive-index.mjs integrations/dist",
    ])
      expect(runs.some((r) => r?.startsWith(command))).toBe(true);
    const upload = archives.steps.find(
      (s: { name?: string }) => s.name === "Retain integration archives",
    );
    expect(upload.with).toMatchObject({
      name: `integration-archives-\${{ github.run_attempt }}`,
      "if-no-files-found": "error",
      "retention-days": 3,
    });
    expect(upload.with.path.trim().split("\n")).toEqual(
      [
        "openconditions.tar.gz",
        "crowd-reports.tar.gz",
        "openmapx-acceptance.mjs",
        "integration-archives.json",
      ].map((file) => `integrations/dist/${file}`),
    );
  });
  it("accepts the weekly audit only when ordinary jobs deliberately skipped", () => {
    const scheduled = {
      ...jobs,
      ci: { result: "skipped" },
      tests: { result: "skipped" },
      "python-ci": { result: "skipped" },
      interop: { result: "skipped" },
      native: { result: "skipped" },
      "native-reproducible": { result: "skipped" },
      images: { result: "skipped" },
      integrations: { result: "skipped" },
    };
    expect(run("results", { GITHUB_EVENT_NAME: "schedule" }, scheduled).status).toBe(0);
    expect(
      run(
        "results",
        { GITHUB_EVENT_NAME: "schedule" },
        { ...scheduled, "production-audit": { result: "failure" } },
      ).status,
    ).toBe(1);
    expect(run("results", {}, scheduled).status).toBe(1);
    expect(run("results", { GITHUB_EVENT_NAME: "schedule" }).status).toBe(1);
  });
});

describe("merge queue checks", () => {
  const workflow = (name: string) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
  it("reports the existing protected contexts for the main queue", () => {
    const required = {
      ci: {
        ci: "typecheck / test",
        "python-ci": "python lint / test (openlr-resolver)",
        "required-ci": "required CI",
      },
      "pr-title": { validate: "Validate conventional commit title" },
      cla: { cla: "check / record signature" },
      codeql: { analyze: `Analyze (\${{ matrix.language }})` },
      "dependency-review": { "dependency-review": "review dependencies" },
    };
    for (const [name, contexts] of Object.entries(required)) {
      const file = workflow(name);
      expect(file.on.merge_group, name).toEqual({
        types: ["checks_requested"],
        branches: ["main"],
      });
      for (const [id, check] of Object.entries(contexts)) expect(file.jobs[id].name).toBe(check);
    }
    expect(workflow("codeql").jobs.analyze.strategy.matrix.language).toEqual([
      "javascript-typescript",
      "python",
    ]);
  });
  it("reviews the queue diff without commenting on a nonexistent PR", () => {
    const review = workflow("dependency-review").jobs["dependency-review"];
    const action = review.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("actions/dependency-review-action@"),
    );
    expect(action.with).toMatchObject({
      "base-ref": `\${{ github.event.merge_group.base_sha || '' }}`,
      "head-ref": `\${{ github.event.merge_group.head_sha || '' }}`,
      "comment-summary-in-pr": `\${{ github.event_name == 'pull_request' && 'on-failure' || 'never' }}`,
      "fail-on-severity": "high",
    });
  });
});

describe("Dependabot updates", () => {
  it("groups routine updates per workspace without delaying security updates", () => {
    const { updates } = parse(readFileSync(".github/dependabot.yml", "utf8"));
    expect(updates).toHaveLength(9);
    expect(updates).toContainEqual(
      expect.objectContaining({ "package-ecosystem": "npm", directory: "/docs" }),
    );
    for (const update of updates) {
      expect(update.cooldown).toEqual({ "default-days": 7 });
      expect(update["rebase-strategy"]).toBe("disabled");
      const [batch, ...stacks] = Object.values<Record<string, unknown>>(update.groups);
      expect(batch).toMatchObject({ "applies-to": "version-updates", patterns: ["*"] });
      if (["cargo", "npm", "pip"].includes(update["package-ecosystem"])) {
        expect(batch?.["update-types"]).toEqual(["minor", "patch"]);
        for (const group of stacks) expect(group["update-types"]).toEqual(["major"]);
      }
    }
  });
  it("limits auto-merge to Dependabot-authored patch and minor updates", () => {
    const file = parse(readFileSync(".github/workflows/dependabot-auto-merge.yml", "utf8"));
    expect(file.on).toBe("pull_request");
    const job = file.jobs["auto-merge"];
    expect(job.if).toBe("github.event.pull_request.user.login == 'dependabot[bot]'");
    expect(job.steps).toHaveLength(2);
    const [metadata, merge] = job.steps;
    expect(metadata.uses).toMatch(/^dependabot\/fetch-metadata@[a-f0-9]{40}$/);
    expect(merge.if).toBe(
      "steps.meta.outputs.update-type == 'version-update:semver-patch' || " +
        "steps.meta.outputs.update-type == 'version-update:semver-minor'",
    );
    expect(merge.run).toBe('gh pr merge --auto --squash "$PR_URL"');
  });
});

describe("split test jobs", () => {
  const { jobs: workflow } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const commands: string[] = Object.values<{ steps: { run?: string }[] }>(workflow)
    .flatMap((job) => job.steps.map((step) => step.run ?? ""))
    .filter((command) => command.startsWith("pnpm test"));

  it("builds the site with the documentation lockfile in the required job", () => {
    const step = workflow.ci.steps.find((s: { run?: string }) =>
      s.run?.includes("pnpm -C docs build"),
    );
    expect(step.run.trim().split("\n")).toEqual([
      "pnpm -C docs install --frozen-lockfile",
      "pnpm -C docs typecheck",
      "pnpm -C docs build",
    ]);
  });

  it("runs every Vitest project in exactly one job", () => {
    const projects = (config.test?.projects ?? []).map(
      (project) => (project as { test: { name: string } }).test.name,
    );
    const selected = commands.flatMap((command) =>
      [...command.matchAll(/--project (\S+)/g)].map((match) => match[1]),
    );
    expect(projects.length).toBeGreaterThan(0);
    expect(selected.sort()).toEqual(projects.sort());
  });

  it("runs every part of the split", () => {
    const parts: number[] = workflow.tests.strategy.matrix.part;
    expect(parts).toEqual(parts.map((_, i) => i + 1));
    expect(workflow.tests.name).toBe(`test (\${{ matrix.part }}/${parts.length})`);
    expect(commands.filter((command) => command.includes("--shard"))).toEqual([
      expect.stringMatching(new RegExp(` --shard=\\$\\{\\{ matrix\\.part \\}\\}/${parts.length}$`)),
    ]);
  });

  it("names every job in the main reconciliation and the release evidence", () => {
    const names = Object.values<{
      name: string;
      strategy?: { matrix: Record<string, unknown[]> };
    }>(workflow).flatMap(({ name, strategy }) => {
      const [axis] = Object.entries(strategy?.matrix ?? {});
      return axis
        ? axis[1].map((value) => name.replace(`\${{ matrix.${axis[0]} }}`, String(value)))
        : [name];
    });
    const evidence = spawnSync(
      "python3",
      [
        "-c",
        "import json, runpy; m = runpy.run_path('scripts/trusted-main-image-evidence.py'); print(json.dumps([*m['GATES'], m['PRODUCER_JOB']]))",
      ],
      { encoding: "utf8" },
    );
    expect(evidence.status, evidence.stderr).toBe(0);
    expect(JSON.parse(evidence.stdout).sort()).toEqual([...names].sort());
    // The reconciliation reads the image jobs through their aggregate, and the
    // evidence job only starts after full main qualification.
    expect([...coverage].sort()).toEqual(
      names
        .filter((name) => !name.startsWith("image (") && name !== "trusted main image evidence")
        .sort(),
    );
  });
});

describe("immutable dispatch source command", () => {
  it("accepts ordinary CI and exact main recovery", () => {
    expect(run("source").status).toBe(0);
    expect(
      run("source", {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        EXPECTED_MAIN_SHA: "a".repeat(40),
      }).status,
    ).toBe(0);
  });
  it.each([
    { EXPECTED_MAIN_SHA: "b".repeat(40) },
    { EXPECTED_MAIN_SHA: "A".repeat(40) },
    { EXPECTED_MAIN_SHA: "a".repeat(39) },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_EVENT_NAME: "push" },
  ])("rejects a stale or unauthorized recovery: %j", (changes) => {
    expect(
      run("source", {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        EXPECTED_MAIN_SHA: "a".repeat(40),
        ...changes,
      }).status,
    ).toBe(1);
  });
  it("does not qualify PR, queue, schedule, feature dispatch, or incomplete main coverage", () => {
    const full = { ...jobs, "required-ci": { result: "success" } };
    expect(
      run("full-main", { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, full).status,
    ).toBe(0);
    for (const changes of [
      {},
      queue,
      { ...queue, GITHUB_REF: "refs/heads/main" },
      { GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main" },
      { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/feature" },
    ])
      expect(run("full-main", changes, full).status).toBe(1);
    expect(
      run(
        "full-main",
        { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" },
        { ...full, interop: { result: "skipped" } },
      ).status,
    ).toBe(1);
  });
});
