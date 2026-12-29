import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testDirectory } from "./test-directory.js";

const workflow = parse(readFileSync(".github/workflows/docs.yml", "utf8"));
const job = workflow.jobs.docs;
const steps = job.steps;
const publish = steps.at(-1);
const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const image = "registry.invalid/openconditions/docs";
const rollback = `${image}:${sha}-123-2`;

describe("documentation image workflow", () => {
  const expression = (key: string) => `\${{ ${key} }}`;
  const source = expression("steps.source.outputs.commit");
  const candidate = expression("steps.build.outputs.digest");

  it("only publishes current main from the project repository", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "schedule", "workflow_dispatch"]);
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.on.push.paths).toEqual(
      expect.arrayContaining([
        "docs/**",
        ".github/workflows/docs.yml",
        "scripts/publish-docs-image.sh",
      ]),
    );
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    expect(job.if).toContain("github.repository_id == '1276024943'");
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.permissions).toEqual({
      contents: "read",
      packages: "write",
      "security-events": "write",
    });
    expect(steps[0].with).toEqual({ ref: "refs/heads/main", "persist-credentials": false });
    expect(steps[0].id).toBe("source");
    expect(workflow.env.IMAGE).toBe("ghcr.io/openconditions/docs");
    for (const step of steps) {
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
  });

  it("requires both scans of the built digest before any tags can move", () => {
    const build = steps.find((s: { id?: string }) => s.id === "build");
    expect(build.with).toMatchObject({
      context: "docs",
      file: "docs/Dockerfile",
      platforms: "linux/amd64",
      provenance: "mode=max",
      sbom: true,
    });
    expect(build.with.outputs).toContain("push-by-digest=true");
    expect(build.with.tags).toBeUndefined();
    expect(build.with["no-cache"]).toContain("github.event_name == 'schedule'");
    expect(build.with.labels).toContain(`org.opencontainers.image.revision=${source}`);
    const scans = steps.filter((s: { uses?: string }) =>
      s.uses?.startsWith("aquasecurity/trivy-action@"),
    );
    expect(scans).toHaveLength(2);
    expect(steps.indexOf(scans[0])).toBeGreaterThan(steps.indexOf(build));
    for (const step of [...scans, publish]) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    for (const scan of scans) {
      expect(scan.with["image-ref"]).toBe(`${expression("env.IMAGE")}@${candidate}`);
      expect(scan.with.severity).toBe("CRITICAL,HIGH");
    }
    expect(scans[0].with).toMatchObject({
      format: "sarif",
      "ignore-unfixed": "false",
      "exit-code": "0",
    });
    expect(scans[1].with).toMatchObject({ "ignore-unfixed": "true", "exit-code": "1" });
    expect(steps.at(-2).with).toMatchObject({
      sarif_file: scans[0].with.output,
      sha: source,
      ref: "refs/heads/main",
    });
    expect(publish.env).toEqual({
      DIGEST: candidate,
      RELEASE_SHA: source,
    });
    expect(publish.run).toBe("bash scripts/publish-docs-image.sh");
  });
});

function run(scenario: string, value = digest) {
  const temp = testDirectory("docs-registry-");
  const calls = join(temp, "calls");
  const summary = join(temp, "summary");
  writeFileSync(calls, "");
  writeFileSync(summary, "");
  writeFileSync(join(temp, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(
    join(temp, "docker"),
    `#!/bin/sh
set -eu
echo "$*" >> "$CALLS"
case "$3" in
  create) [ "$SCENARIO" != push-error ] ;;
  inspect)
    case "$SCENARIO" in
      stale) echo "sha256:old" ;;
      retry)
        if [ ! -e "$MARK" ]; then echo stale > "$MARK"; exit 1; fi
        if [ -s "$MARK" ]; then : > "$MARK"; echo "sha256:old"; exit 0; fi
        echo "$DIGEST" ;;
      *) echo "$DIGEST" ;;
    esac ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["scripts/publish-docs-image.sh"], {
    encoding: "utf8",
    env: {
      PATH: `${temp}:/usr/bin:/bin`,
      CALLS: calls,
      MARK: join(temp, "mark"),
      SCENARIO: scenario,
      IMAGE: image,
      DIGEST: value,
      RELEASE_SHA: sha,
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  return {
    ...result,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    summary: readFileSync(summary, "utf8"),
  };
}

describe("docs registry tags", () => {
  it("verifies the rollback tag and commit tag before latest", () => {
    const result = run("ok");
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(
      [rollback, `${image}:${sha}`, `${image}:latest`].flatMap((ref) => [
        `buildx imagetools create --prefer-index=false --tag ${ref} ${image}@${digest}`,
        `buildx imagetools inspect ${ref} --format {{.Manifest.Digest}}`,
      ]),
    );
    expect(result.summary).toContain(rollback);
    expect(result.summary).toContain(`${image}@${digest}`);
  });
  it("retries unavailable and stale reads", () => {
    const result = run("retry");
    expect(result.status).toBe(0);
    expect(result.calls.slice(1, 4)).toEqual(Array(3).fill(result.calls[1]));
  });
  it.each(["", "latest", "sha256:bad"])("rejects an invalid digest before tagging (%s)", (bad) => {
    const result = run("ok", bad);
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
  });
  it.each(["push-error", "stale"])("stops before latest on %s", (error) => {
    const result = run(error);
    expect(result.status).toBe(1);
    expect(result.calls).toHaveLength(error === "stale" ? 13 : 1);
    expect(result.calls.join(" ")).not.toContain(":latest");
    expect(result.summary).toBe("");
  });
});
