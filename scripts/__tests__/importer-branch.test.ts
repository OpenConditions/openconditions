import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { testDirectory } from "./test-directory.js";

const SCRIPT = resolve("scripts/importer-branch.mjs");

describe("the branch importer releases are published on", () => {
  let remote: string;
  let checkout: string;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { cwd: checkout, encoding: "utf8" });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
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

  it("starts empty, and then holds the newest bundle alone", () => {
    expect(published()).toEqual({ commit: "", text: null });
    expect(run("push", bundle("first")).status).toBe(0);
    const first = published();
    expect(first.text).toBe("first");
    expect(run("push", bundle("second"), first.commit).status).toBe(0);
    const second = published();
    expect(second.text).toBe("second");
    expect(git(remote, "rev-list", "--count", "importers")).toBe("1");
    expect(git(remote, "ls-tree", "--name-only", "importers")).toBe(
      "openconditions-importers.bundle",
    );
  });

  it("does not replace what was published in the meantime, and may repeat itself", () => {
    run("push", bundle("first"));
    const { commit } = published();
    expect(run("push", bundle("second"), commit).status).toBe(0);
    const late = run("push", bundle("late"), commit);
    expect(late.status).not.toBe(0);
    expect(run("push", bundle("unaware")).status).not.toBe(0);
    expect(run("push", bundle("second"), commit).status).toBe(0);
    expect(published().text).toBe("second");
  });

  it("takes a missing branch for the start only where no release exists", () => {
    const tree = git(checkout, "hash-object", "-t", "tree", "-w", "/dev/null");
    const commit = git(
      checkout,
      ...["-c", "user.name=t", "-c", "user.email=t@example.org"],
      ...["commit-tree", tree, "-m", "t"],
    );
    git(checkout, "push", "--quiet", "origin", `${commit}:refs/tags/importers-1`);
    for (const args of [
      ["fetch", join(checkout, "fetched")],
      ["push", bundle("first")],
    ]) {
      const { status, stderr } = run(...args);
      expect(status).not.toBe(0);
      expect(stderr).toContain("their branch is gone");
    }
  });
});
