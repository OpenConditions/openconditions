#!/usr/bin/env node
/**
 * The branch importer releases are published on: one commit without a parent,
 * that holds the newest bundle and nothing else. Every server downloads that file,
 * so the branch is the address; what may be believed of it, the signatures say.
 *
 *   importer-branch.mjs fetch <bundle>
 *     Writes the published bundle and prints the commit that holds it, or prints
 *     nothing when no release was ever published.
 *   importer-branch.mjs push <bundle> [commit]
 *     Publishes the bundle in place of the one `commit` holds, and refuses when
 *     another was published since.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const REMOTE = "origin";
const BRANCH = "refs/heads/importers";
const FILE = "openconditions-importers.bundle";
/** Beyond what a bundle may hold. */
const MAX_BYTES = 512 * 1024 * 1024;

const git = (args, options = {}) =>
  execFileSync("git", args, {
    maxBuffer: MAX_BYTES,
    stdio: ["pipe", "pipe", "inherit"],
    ...options,
  });
const line = (args, options) => git(args, options).toString("utf8").trim();

/** The published commit, undefined where there is none. */
function publishedCommit() {
  const refs = line(["ls-remote", REMOTE, BRANCH, "refs/tags/importers-*"])
    .split("\n")
    .filter(Boolean)
    .map((entry) => entry.split("\t"));
  const commit = refs.find(([, name]) => name === BRANCH)?.[0];
  if (commit === undefined && refs.length > 0) {
    throw new Error("releases were published, but their branch is gone: restore it first");
  }
  if (commit !== undefined) {
    git(["fetch", "--quiet", "--no-tags", "--depth=1", REMOTE, commit]);
  }
  return commit;
}

function fetchBundle(path) {
  const commit = publishedCommit();
  if (commit === undefined) return;
  writeFileSync(path, git(["cat-file", "blob", `${commit}:${FILE}`]));
  process.stdout.write(`${commit}\n`);
}

function pushBundle(path, expected = "") {
  const blob = line(["hash-object", "-w", "--no-filters", "--", path]);
  const current = publishedCommit();
  // A repeated run finds its own bundle there.
  if (current !== undefined && line(["rev-parse", `${current}:${FILE}`]) === blob) return;
  const tree = line(["mktree"], { input: `100644 blob ${blob}\t${FILE}\n` });
  const identity = {
    GIT_AUTHOR_NAME: "github-actions[bot]",
    GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  };
  const commit = line(["commit-tree", tree, "-m", "Publish importers"], {
    env: {
      ...process.env,
      ...identity,
      GIT_COMMITTER_NAME: identity.GIT_AUTHOR_NAME,
      GIT_COMMITTER_EMAIL: identity.GIT_AUTHOR_EMAIL,
    },
  });
  git([
    "push",
    "--quiet",
    `--force-with-lease=${BRANCH}:${expected}`,
    REMOTE,
    `${commit}:${BRANCH}`,
  ]);
}

const [command, path, commit] = process.argv.slice(2);
if (command === "fetch" && path) fetchBundle(path);
else if (command === "push" && path) pushBundle(path, commit);
else {
  process.stderr.write("usage: importer-branch.mjs fetch <bundle> | push <bundle> [commit]\n");
  process.exitCode = 2;
}
