import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controls, producer, producerManifestSha256 } from "../check-docker-contexts.mjs";
import { check, commit, fixture, put, run } from "./docker-context-fixtures.js";

const owned: string[] = [];
afterEach(() => {
  for (const p of owned.splice(0)) rmSync(p, { recursive: true, force: true });
});
function setup() {
  const f = fixture();
  owned.push(f.repo);
  return f;
}
function fakeDocker(body: string) {
  const bin = mkdtempSync(join(tmpdir(), "oc-context-tool-"));
  owned.push(bin);
  put(bin, "docker", `#!${process.execPath}\n${body}\n`);
  chmodSync(join(bin, "docker"), 0o755);
  return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
}

describe("Docker context command failure honesty", () => {
  it("rejects missing commits before starting BuildKit", () => {
    const { repo, a } = setup();
    const r = check(repo, a, "1".repeat(40), fakeDocker("throw new Error('should not start')"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("commit");
  });
  it("rejects malformed identities without interpreting shell text", () => {
    const { repo, a } = setup();
    const r = check(repo, a, "$(touch escaped)");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("40 lowercase hex");
  });
  it("fails actionably when Docker is missing", () => {
    const { repo, a } = setup();
    const bin = mkdtempSync(join(tmpdir(), "oc-context-no-docker-"));
    owned.push(bin);
    for (const tool of ["git", "tar"]) symlinkSync(run(repo, "which", [tool]), join(bin, tool));
    const r = check(repo, a, a, { ...process.env, PATH: bin });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docker buildx");
  });
  it.each(["process.exit(17)", "process.exit(0)"])(
    "rejects failed or absent exports (%s)",
    (body) => {
      const { repo, a } = setup();
      const r = check(repo, a, a, fakeDocker(body));
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
    },
  );
  it("rejects an export symlink without following it", () => {
    const { repo, a } = setup();
    const body = `const fs=require('node:fs'); const path=require('node:path'); const arg=process.argv.find(x=>x.startsWith('type=local,dest=')); if(arg){const p=arg.slice('type=local,dest='.length); fs.mkdirSync(p,{recursive:true});fs.symlinkSync('/etc/passwd',path.join(p,'escape')); const m=process.argv[process.argv.indexOf('--metadata-file')+1]; fs.writeFileSync(m,JSON.stringify({'buildx.build.ref':'fixture/build/ref'}));}`;
    const r = check(repo, a, a, fakeDocker(body));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("regular");
  });
  it("does not claim or retain a partial failed export or modify the source/index", () => {
    const { repo, a } = setup();
    const scratch = mkdtempSync(join(tmpdir(), "oc-context-cleanup-"));
    owned.push(scratch);
    const index = readFileSync(join(repo, ".git/index"));
    const source = readFileSync(join(repo, "package.json"));
    const env = fakeDocker(
      `const fs=require('node:fs'); const arg=process.argv.find(x=>x.startsWith('type=local,dest=')); if(arg){const p=arg.slice('type=local,dest='.length); fs.mkdirSync(p,{recursive:true});fs.writeFileSync(p+'/partial','partial');} process.exit(17);`,
    );
    const r = check(repo, a, a, { ...env, TMPDIR: scratch });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(readdirSync(scratch)).toEqual([]);
    expect(readFileSync(join(repo, ".git/index"))).toEqual(index);
    expect(readFileSync(join(repo, "package.json"))).toEqual(source);
    expect(run(repo, "git", ["rev-parse", "HEAD"])).toBe(a);
  });
  it.each(["{}", "not-json"])("rejects malformed BuildKit metadata: %s", (metadata) => {
    const { repo, a } = setup();
    const body = `const fs=require('node:fs'); const m=process.argv[process.argv.indexOf('--metadata-file')+1]; fs.writeFileSync(m,${JSON.stringify(metadata)});`;
    const r = check(repo, a, a, fakeDocker(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("BuildKit");
  });
  it.each(["content", "mode"])(
    "identifies a rejected export %s mismatch without weakening it",
    (kind) => {
      const { repo, a } = setup();
      const env = fakeDocker(`const fs=require('node:fs'); const path=require('node:path');
const output=process.argv.find(x=>x.startsWith('type=local,dest=')).slice('type=local,dest='.length);
const source=process.argv.at(-1); fs.mkdirSync(output,{recursive:true});
for(const name of ['package.json','pnpm-lock.yaml']) fs.copyFileSync(path.join(source,name),path.join(output,name));
${kind === "content" ? "fs.writeFileSync(path.join(output,'package.json'),'rewritten');" : "fs.chmodSync(path.join(output,'package.json'),0o600);"}
fs.writeFileSync(process.argv[process.argv.indexOf('--metadata-file')+1],JSON.stringify({'buildx.build.ref':'fixture/build/ref'}));`);
      const result = check(repo, a, a, env);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("export content/mode differs from archived source");
      expect(result.stderr).toContain('"image":"ingest"');
      expect(result.stderr).toContain('"side":"a"');
      expect(result.stderr).toContain('"path":"package.json"');
      expect(result.stderr).toContain('"expected":');
      expect(result.stderr).toContain('"actual":');
    },
  );
  it("rejects export-ignore archives that omit committed input", () => {
    const { repo, a } = setup();
    put(repo, ".gitattributes", "package.json export-ignore\n");
    const started = join(repo, ".git/docker-started");
    const env = fakeDocker(
      `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started'); process.exit(1);`,
    );
    const r = check(repo, a, commit(repo), env);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/ENOENT.*[/\\]b[/\\]package\.json/);
    expect(existsSync(started)).toBe(false);
  });
  it("rejects tracked symlinks before archive extraction", () => {
    const { repo, a } = setup();
    symlinkSync("/etc/passwd", join(repo, "escape"));
    const b = commit(repo);
    const r = check(repo, a, b);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("regular Git");
  });
  it.each([
    "services/ingest/Dockerfile",
    ".dockerignore",
    "services/openlr-resolver/.dockerignore",
    ".github/workflows/ci.yml",
  ])("rejects changed build controls: %s", (path) => {
    const { repo, a } = setup();
    put(repo, path, `${readFileSync(join(repo, path), "utf8")}\n# changed\n`);
    const r = check(repo, a, commit(repo));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("build control changed");
  });
  it("rejects a producer using the wrong context", () => {
    const { repo } = setup();
    const p = ".github/workflows/ci.yml";
    put(
      repo,
      p,
      readFileSync(join(repo, p), "utf8").replace(
        "image: [ingest, contributions-api, federation, openlr-resolver]",
        "image: [ingest, contributions-api, federation]",
      ),
    );
    const a = commit(repo);
    const r = check(repo, a, a);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("producer");
  });
  it("rejects helper-only edits under scripts/lib/container_images in producer() and controls()", () => {
    const { repo, a } = setup();
    const helperPath = "scripts/lib/container_images/common.py";
    put(repo, helperPath, `${readFileSync(join(repo, helperPath), "utf8")}\n# helper drift\n`);
    const b = commit(repo);
    const noDocker = fakeDocker("throw new Error('should not start')");
    // Present in one tree (a -> b)
    const oneTree = check(repo, a, b, noDocker);
    expect(oneTree.status).toBe(1);
    expect(oneTree.stderr).toContain("unsupported CI producer context/recipe policy");
    // Present in both trees (b -> b)
    const bothTrees = check(repo, b, b, noDocker);
    expect(bothTrees.status).toBe(1);
    expect(bothTrees.stderr).toContain("unsupported CI producer context/recipe policy");
    // Direct producer() and controls() assertions
    const clean = setup();
    expect(() => producer(clean.repo)).not.toThrow();
    expect(() => producer(repo)).toThrow(/unsupported CI producer context\/recipe policy/);
    expect(() => controls(clean.repo, repo)).toThrow(`build control changed: ${helperPath}`);
  });
  it("rejects adding a file under scripts/lib/container_images in producer() and controls()", () => {
    const { repo, a } = setup();
    const addedPath = "scripts/lib/container_images/extra.py";
    put(repo, addedPath, "EXTRA = True\n");
    const b = commit(repo);
    const noDocker = fakeDocker("throw new Error('should not start')");
    for (const [left, right] of [
      [a, b],
      [b, b],
    ] as const) {
      const r = check(repo, left, right, noDocker);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("unsupported CI producer context/recipe policy");
    }
    const clean = setup();
    expect(() => producer(repo)).toThrow(/unsupported CI producer context\/recipe policy/);
    expect(() => controls(clean.repo, repo)).toThrow(`build control changed: ${addedPath}`);
  });
  it("rejects deleting a file under scripts/lib/container_images in producer() and controls()", () => {
    const { repo, a } = setup();
    const deletedPath = "scripts/lib/container_images/scanner.py";
    rmSync(join(repo, deletedPath));
    const b = commit(repo);
    const noDocker = fakeDocker("throw new Error('should not start')");
    for (const [left, right] of [
      [a, b],
      [b, b],
    ] as const) {
      const r = check(repo, left, right, noDocker);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("unsupported CI producer context/recipe policy");
    }
    const clean = setup();
    expect(() => producer(repo)).toThrow(/unsupported CI producer context\/recipe policy/);
    expect(() => controls(clean.repo, repo)).toThrow(`build control changed: ${deletedPath}`);
  });
  it("rejects mode changes and non-regular entries under scripts/lib/container_images", () => {
    const clean = setup();
    const modeDrift = setup();
    const helperPath = "scripts/lib/container_images/common.py";
    chmodSync(join(modeDrift.repo, helperPath), 0o755);
    expect(producerManifestSha256(modeDrift.repo)).not.toBe(producerManifestSha256(clean.repo));
    expect(() => producer(modeDrift.repo)).toThrow(
      /unsupported CI producer context\/recipe policy/,
    );
    expect(() => controls(clean.repo, modeDrift.repo)).toThrow(
      `build control changed: ${helperPath}`,
    );

    const linked = setup();
    symlinkSync("/etc/passwd", join(linked.repo, "scripts/lib/container_images/link.py"));
    expect(() => producerManifestSha256(linked.repo)).toThrow(/regular/);
    expect(() => controls(clean.repo, linked.repo)).toThrow(/regular/);
  });
});
