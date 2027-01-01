import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { testDirectory } from "./test-directory.js";

const SCRIPT = resolve("scripts/importer-branch.mjs");

describe("the branch importer releases are published on", () => {
  let remote: string;
  let checkout: string;
  const env = () => ({
    PATH: process.env.PATH,
    HOME: checkout,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { cwd: checkout, env: env(), encoding: "utf8" });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: env(), encoding: "utf8" }).trim();
  const source = (message: string) =>
    git(
      checkout,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.org",
      "commit-tree",
      git(checkout, "hash-object", "-t", "tree", "-w", "/dev/null"),
      "-m",
      message,
    );
  const push = (...args: string[]) => {
    const { status, stderr } = run("push", ...args);
    expect(status, stderr).toBe(0);
  };
  const refuse = (reason: string, ...args: string[]) => {
    const { status, stderr } = run("push", ...args);
    expect(status).not.toBe(0);
    expect(stderr).toContain(reason);
  };
  const bundle = (text: string) => {
    const path = join(checkout, `${text}.bundle`);
    writeFileSync(path, text);
    return path;
  };
  const published = () => {
    const path = join(checkout, "fetched");
    const { status, stdout, stderr } = run("fetch", path);
    expect(status, stderr).toBe(0);
    return { commit: stdout.trim(), text: existsSync(path) ? readFileSync(path, "utf8") : null };
  };

  beforeEach(() => {
    remote = testDirectory("importer-remote-");
    checkout = testDirectory("importer-checkout-");
    git(remote, "init", "--quiet", "--bare");
    git(checkout, "init", "--quiet");
    git(checkout, "remote", "add", "origin", remote);
  });

  it("tags each reviewed source and holds the newest bundle alone", () => {
    expect(published()).toEqual({ commit: "", text: null });
    const one = source("one");
    const two = source("two");
    refuse("needs its release tag", bundle("first"), "");
    push(bundle("first"), "", "1", one);
    const first = published();
    expect(first.text).toBe("first");
    push(bundle("second"), first.commit, "2", two);
    const second = published();
    expect(second.text).toBe("second");
    expect(git(remote, "rev-parse", "refs/tags/importers-1")).toBe(one);
    expect(git(remote, "rev-parse", "refs/tags/importers-2")).toBe(two);
    expect(git(remote, "rev-list", "--count", "importers")).toBe("1");
    expect(git(remote, "ls-tree", "--name-only", "importers")).toBe(
      "openconditions-importers.bundle",
    );
  });

  it("leaves no branch when the remote refuses the first source tag", () => {
    writeFileSync(
      join(remote, "hooks/update"),
      '#!/bin/sh\n[ "$1" = refs/tags/importers-1 ] || exit 0\necho "tag refused" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    refuse("tag refused", bundle("first"), "", "1", source("one"));
    expect(published()).toEqual({ commit: "", text: null });
  });

  it("does not replace what was published in the meantime, and may repeat itself", () => {
    const one = source("one");
    const two = source("two");
    push(bundle("first"), "", "1", one);
    const { commit } = published();
    push(bundle("first"), "", "1", one);
    push(bundle("second"), commit, "2", two);
    const second = published();
    const moved = "another publication took place";
    refuse(moved, bundle("late"), commit, "3", source("late"));
    refuse(moved, bundle("unaware"), "", "3", one);
    refuse("tag does not match", bundle("second"), commit, "2", one);
    refuse(moved, bundle("changed"), second.commit, "2", two);
    push(bundle("second"), commit, "2", two);
    expect(published()).toEqual(second);
    push(bundle("renewed"), second.commit);
    push(bundle("renewed"), second.commit);
    expect(published().text).toBe("renewed");
    expect(git(remote, "tag", "--list")).toBe("importers-1\nimporters-2");
  });

  it("takes a missing branch for the start only where no release exists", () => {
    const commit = source("one");
    git(checkout, "push", "--quiet", "origin", `${commit}:refs/tags/importers-1`);
    for (const args of [
      ["fetch", join(checkout, "fetched")],
      ["push", bundle("second"), "", "2", source("two")],
    ]) {
      const { status, stderr } = run(...args);
      expect(status).not.toBe(0);
      expect(stderr).toContain("their branch is gone");
    }
  });
});
