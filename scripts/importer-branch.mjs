#!/usr/bin/env node
/**
 * The branch importer releases are published on: one commit without a parent,
 * that holds the newest bundle and nothing else. Every server downloads that file,
 * so the branch is the address; what may be believed of it, the signatures say.
 *
 *   importer-branch.mjs fetch <bundle>
 *     Writes the published bundle and prints the commit that holds it, or prints
 *     nothing when no release was ever published.
 *   importer-branch.mjs push <bundle> <commit> [sequence source]
 *     Publishes the bundle in place of the one `commit` holds, and refuses when
 *     another was published since. Create a release tag in the same transaction.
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

/** A branch and its release tags from one advertisement. */
function publishedRefs() {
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
  return { commit, refs: new Map(refs.map(([sha, ref]) => [ref, sha])) };
}

function fetchBundle(path) {
  const { commit } = publishedRefs();
  if (commit === undefined) return;
  writeFileSync(path, git(["cat-file", "blob", `${commit}:${FILE}`]));
  process.stdout.write(`${commit}\n`);
}

function pushBundle(path, expected, sequence, source) {
  const { commit: current, refs } = publishedRefs();
  const tag = sequence === undefined ? undefined : `refs/tags/importers-${sequence}`;
  if (tag && (!/^[1-9]\d{0,8}$/.test(sequence) || !/^[a-f0-9]{40}$/.test(source))) {
    throw new Error("expected the reviewed release number and source commit");
  }
  if (!tag && !expected) throw new Error("a first publication needs its release tag");
  const blob = line(["hash-object", "-w", "--no-filters", "--", path]);
  // The runner may have lost the response to a successful atomic write.
  if (current && line(["rev-parse", `${current}:${FILE}`]) === blob) {
    if (tag && refs.get(tag) !== source) throw new Error("the release tag does not match");
    return;
  }
  if ((current ?? "") !== expected || (tag && refs.has(tag))) {
    throw new Error("another publication took place since review");
  }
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
    "--atomic",
    `--force-with-lease=${BRANCH}:${expected}`,
    ...(tag ? [`--force-with-lease=${tag}:`] : []),
    REMOTE,
    `${commit}:${BRANCH}`,
    ...(tag ? [`${source}:${tag}`] : []),
  ]);
}

const [command, path, commit, sequence, source] = process.argv.slice(2);
if (command === "fetch" && path) fetchBundle(path);
else if (command === "push" && path && commit !== undefined)
  pushBundle(path, commit, sequence, source);
else {
  process.stderr.write(
    "usage: importer-branch.mjs fetch <bundle> | push <bundle> <commit> [sequence source]\n",
  );
  process.exitCode = 2;
}
