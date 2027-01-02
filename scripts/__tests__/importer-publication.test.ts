import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { testDirectory } from "./test-directory.js";

interface Step {
  name?: string;
  run?: string;
}
const workflow = parse(readFileSync(".github/workflows/importer-release.yml", "utf8")) as {
  jobs: Record<string, { steps: Step[] }>;
};
const steps = workflow.jobs.publish!.steps.filter(
  ({ name }) => name === "Publish it to every server" || name === "Keep the release",
);

// Real workflow shell and Git objects. Replace GitHub and the push transport only.
// One local ref transaction models the remote conditional write, including a lost reply.
function repository() {
  const cwd = testDirectory("importer-branch-");
  const file = (name: string) => join(cwd, name);
  const env = {
    PATH: `${cwd}:${process.env.PATH}`,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    RUNNER_TEMP: cwd,
    SEQUENCE: "7",
    DIGEST: "a".repeat(64),
    REPLACES: "",
    GITHUB_SHA: "",
    REAL_GIT: execFileSync("which", ["git"], { encoding: "utf8" }).trim(),
  };
  const git = (...args: string[]) =>
    execFileSync(env.REAL_GIT, args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "-q");
  git("remote", "add", "origin", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "Source",
    "--allow-empty",
  );
  env.GITHUB_SHA = git("rev-parse", "HEAD");
  mkdirSync(file("scripts"));
  copyFileSync("scripts/importer-branch.mjs", file("scripts/importer-branch.mjs"));
  mkdirSync(file("bundle"));
  writeFileSync(file("bundle/importers.bundle"), "reviewed");
  writeFileSync(
    file("git"),
    `#!/bin/bash
set -eu
if [[ $1 != push ]]; then exec "$REAL_GIT" "$@"; fi
shift
declare -a leases
atomic=false
while [[ $1 != origin ]]; do
  case "$1" in
    --atomic) atomic=true ;;
    --quiet) ;;
    --force-with-lease=*) leases+=("\${1#*=}") ;;
    *) exit 91 ;;
  esac
  shift
done
shift
if [[ "$#" -gt 1 ]]; then "$atomic"; fi
[ "$#" = "\${#leases[@]}" ]
i=0
for spec; do
  ref=\${spec#*:}
  [ "\${leases[$i]%:*}" = "$ref" ]
  printf 'update %s %s "%s"\\n' "$ref" "\${spec%:*}" "\${leases[$i]#*:}" >> updates
  i=$((i+1))
done
"$REAL_GIT" update-ref --stdin <updates
rm updates
[ "$FAIL_AFTER" != refs ]
`,
    { mode: 0o755 },
  );
  writeFileSync(
    file("gh"),
    `#!/bin/bash
set -eu
case "$1 $2" in
  'auth setup-git') exit 0 ;;
  'release view')
    [ -f draft ] || exit 1
    assets='[]'
    if [ -f retained ]; then assets='[{"name":"openconditions-importers-7.bundle"}]'; fi
    printf '{"isDraft":%s,"assets":%s}\\n' "$(cat draft)" "$assets"
    exit 0 ;;
  'release create')
    if [[ "$*" != *--verify-tag* ]]; then
      "$REAL_GIT" tag "$3" "$GITHUB_SHA"
      cp "$4" retained
      echo false >draft
      exit 0
    fi
    "$REAL_GIT" rev-parse --verify "refs/tags/$3" >/dev/null
    [ ! -f draft ]
    [[ "$*" == *--verify-tag* && "$*" == *--draft* ]]
    echo true >draft ;;
  'release upload')
    [ "$(cat draft)" = true ] && [ ! -f retained ] || exit 3
    cp "$4" retained ;;
  'release download')
    cp retained "\${!#}"
    exit 0 ;;
  'release edit') [ -f retained ]; echo false >draft ;;
  *) exit 99 ;;
esac
[ "$FAIL_AFTER" != "$2" ]
`,
    { mode: 0o755 },
  );
  const run = (after = "", over: Record<string, string> = {}) =>
    spawnSync("bash", ["-ec", steps.map((s) => s.run).join("\n")], {
      cwd,
      env: { ...env, FAIL_AFTER: after, ...over },
      encoding: "utf8",
    });
  const fetch = () =>
    spawnSync(process.execPath, ["scripts/importer-branch.mjs", "fetch", "fetched"], {
      cwd,
      env,
      encoding: "utf8",
    });
  return { file, git, run, fetch, env };
}

it("bootstraps once, resumes after each write and never replaces an established publication", () => {
  const { file, git, run, fetch, env } = repository();
  expect(fetch()).toMatchObject({ status: 0, stdout: "" });
  expect(run("refs").status).not.toBe(0);
  expect(fetch().stdout.trim()).toMatch(/^[a-f0-9]{40}$/);
  expect(readFileSync(file("fetched"), "utf8")).toBe("reviewed");
  expect(git("rev-parse", "refs/tags/importers-7")).toBe(env.GITHUB_SHA);
  const head = git("rev-parse", "refs/heads/importers");
  expect(existsSync(file("draft"))).toBe(false);
  expect(run("create").status).not.toBe(0);
  expect(readFileSync(file("draft"), "utf8").trim()).toBe("true");
  expect(run("upload").status).not.toBe(0);
  expect(readFileSync(file("retained"), "utf8")).toBe("reviewed");
  expect(run("edit").status).not.toBe(0);
  expect(readFileSync(file("draft"), "utf8").trim()).toBe("false");
  const resumed = run();
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(git("rev-parse", "refs/heads/importers")).toBe(head);
  writeFileSync(file("retained"), "conflict");
  expect(run().status).not.toBe(0);
  expect(readFileSync(file("retained"), "utf8")).toBe("conflict");
  writeFileSync(file("bundle/importers.bundle"), "different signature");
  expect(run("", { SEQUENCE: "8" }).status).not.toBe(0);
  expect(git("rev-parse", "refs/heads/importers")).toBe(head);
  expect(git("tag", "--list")).toBe("importers-7");
  git("update-ref", "-d", "refs/heads/importers");
  expect(fetch().stderr).toContain("restore it first");
  expect(run().stderr).toContain("restore it first");
  expect(git("branch", "--list", "importers")).toBe("");
});

it("refuses a concurrent first publication, including a changed source for identical bytes", () => {
  const { run, git, file } = repository();
  const first = run();
  expect(first.status, first.stderr).toBe(0);
  expect(run("", { GITHUB_SHA: "b".repeat(40) }).status).not.toBe(0);
  writeFileSync(file("bundle/importers.bundle"), "other");
  expect(run("", { REPLACES: git("rev-parse", "refs/heads/importers") }).status).not.toBe(0);
  expect(git("show", "refs/heads/importers:openconditions-importers.bundle")).toBe("reviewed");
});
