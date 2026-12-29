import { chmodSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { put } from "./docker-context-fixtures.js";
import { setupRelease } from "./product-release-fixtures.js";

it.each([
  "container/environment",
  "configSchema",
  "provides",
  "ownsSchema",
  "container/image",
  "version",
  "container/digest",
])("rejects forbidden field/value %s", (key) => {
  const f = setupRelease(),
    p = "services/ingest/service.json",
    d = JSON.parse(readFileSync(join(f.repo, p), "utf8"));
  const bits = key.split("/");
  let o = d;
  for (const b of bits.slice(0, -1)) o = o[b];
  o[bits.at(-1)!] = "forbidden";
  put(f.repo, p, JSON.stringify(d));
  const r = f.check();
  expect(r.status).toBe(1);
});
it.each([
  "package.json",
  "pnpm-lock.yaml",
  "feeds/roads/de.jsonc",
  "services/ingest/Dockerfile",
  ".dockerignore",
])("rejects nonmetadata change %s", (p) => {
  const f = setupRelease();
  put(f.repo, p, readFileSync(join(f.repo, p), "utf8") + "\n");
  expect(f.check().status).toBe(1);
});
it.each(["unknown", "producer", "images", "source", "duplicate", "platform", "artifact", "order"])(
  "rejects malformed candidate/binding %s",
  (kind) => {
    const f = setupRelease(),
      d = structuredClone(f.candidate);
    if (kind === "unknown") Reflect.set(d, "extra", 1);
    if (kind === "producer") d.producer.runId = 2;
    if (kind === "images") delete d.images.federation;
    const ingestImage = d.images["ingest"];
    if (!ingestImage) throw new Error("expected ingest image fixture");
    if (kind === "source") ingestImage.buildSourceSha = "0".repeat(40);
    if (kind === "platform") ingestImage.platforms = ["linux/arm64"];
    if (kind === "artifact") ingestImage.sbomArtifactId = 0;
    if (kind === "order") {
      const p = "extension.json",
        e = JSON.parse(readFileSync(join(f.repo, p), "utf8"));
      e.services.reverse();
      put(f.repo, p, JSON.stringify(e));
    }
    put(
      f.repo,
      `docs/release-notes/${f.version}.json`,
      kind === "duplicate"
        ? JSON.stringify(d).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')
        : JSON.stringify(d),
    );
    expect(f.check().status).toBe(1);
  },
);
it.each(["mode", "symlink"])("rejects %s descriptor", (kind) => {
  const f = setupRelease(),
    p = join(f.repo, "extension.json");
  if (kind === "mode") chmodSync(p, 0o755);
  else {
    rmSync(p);
    symlinkSync("services/ingest/service.json", p);
  }
  expect(f.check().status).toBe(1);
});
it.each(["platform", "membership", "ref", "optional-ref", "optional-flag"])(
  "rejects extension %s drift",
  (kind) => {
    const f = setupRelease(),
      p = "extension.json",
      e = JSON.parse(readFileSync(join(f.repo, p), "utf8"));
    if (kind === "platform") e.platform = "2.0";
    if (kind === "membership") e.services.push(e.services[0]);
    if (kind === "ref") e.services[0].ref = "main";
    if (kind === "optional-ref") e.services[2].ref = "main";
    if (kind === "optional-flag") e.services[2].optional = false;
    put(f.repo, p, JSON.stringify(e));
    expect(f.check().status).toBe(1);
  },
);
type Release = ReturnType<typeof setupRelease>;
type Built = { sha256: string; buildSourceSha: string; archiveArtifactId: number };
type Candidate = Omit<Release["candidate"], "integrations" | "acceptance"> & {
  integrations: Partial<Record<"openconditions" | "crowd-reports", Built>>;
  acceptance?: Built;
};
type Extension = {
  changelog: string;
  config: { key: string }[];
  integrations: { id: string; artifact: string; sha256: string }[];
};
function editExtension(f: Release, edit: (e: Extension) => void) {
  const p = "extension.json",
    e = JSON.parse(readFileSync(join(f.repo, p), "utf8"));
  edit(e);
  put(f.repo, p, JSON.stringify(e));
}
function editCandidate(f: Release, edit: (c: Candidate) => void) {
  const c: Candidate = structuredClone(f.candidate);
  edit(c);
  put(f.repo, `docs/release-notes/${f.version}.json`, JSON.stringify(c));
  put(f.repo, ".git/producer.json", JSON.stringify(c));
}
it("matches prepared metadata to commit A's archives and leaves Docker contexts unchecked", () => {
  const f = setupRelease(),
    r = f.check();
  expect(r.status, r.stderr).toBe(0);
  const { candidate, contexts } = JSON.parse(r.stdout);
  expect(contexts).toBe("NOT_CHECKED");
  expect(candidate.integrations).toEqual(f.candidate.integrations);
  expect(candidate.acceptance).toEqual(f.candidate.acceptance);
});
it.each([
  [
    "hash",
    (e: Extension) => {
      e.integrations[1]!.sha256 = "f".repeat(64);
    },
  ],
  [
    "artifact",
    (e: Extension) => {
      e.integrations[0]!.artifact =
        "https://github.com/OpenConditions/openconditions/releases/download/v0.7.0/openconditions.integration.tar.gz";
    },
  ],
])("refuses an integration %s that differs from the candidate's", (_, edit) => {
  const f = setupRelease();
  editExtension(f, edit);
  const r = f.check();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("integration artifact/hash mismatch");
});
it.each([
  [
    "integration",
    (c: Candidate) => {
      c.integrations["crowd-reports"]!.buildSourceSha = "b".repeat(40);
    },
  ],
  [
    "acceptance program",
    (c: Candidate) => {
      c.acceptance!.buildSourceSha = "b".repeat(40);
    },
  ],
])("refuses an %s built by another commit than the image source", (_, edit) => {
  const f = setupRelease();
  editCandidate(f, edit);
  const r = f.check();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("older/different archive source not approved");
});
it.each([
  [
    "a missing integration",
    (c: Candidate) => {
      delete c.integrations.openconditions;
    },
  ],
  [
    "no acceptance program",
    (c: Candidate) => {
      delete c.acceptance;
    },
  ],
  [
    "an invalid hash",
    (c: Candidate) => {
      c.integrations.openconditions!.sha256 = "C".repeat(64);
    },
  ],
  [
    "an invalid artifact",
    (c: Candidate) => {
      c.acceptance!.archiveArtifactId = 0;
    },
  ],
])("refuses candidate archive evidence with %s", (_, edit) => {
  const f = setupRelease();
  editCandidate(f, edit);
  expect(f.check().status).toBe(1);
});
it.each([
  [
    "changelog",
    (e: Extension) => {
      e.changelog = "https://example.org";
    },
  ],
  [
    "config",
    (e: Extension) => {
      e.config[0]!.key = "otherKey";
    },
  ],
  [
    "integration order",
    (e: Extension) => {
      e.integrations.reverse();
    },
  ],
])("refuses a change to the %s between A and B", (_, edit) => {
  const f = setupRelease();
  editExtension(f, edit);
  const r = f.check();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("frozen extension field changed");
});
it("rejects a structurally valid environment edit before context checks", () => {
  const f = setupRelease(),
    p = "services/ingest/service.json",
    d = JSON.parse(readFileSync(join(f.repo, p), "utf8"));
  expect(typeof d.container.environment.PORT).toBe("string");
  d.container.environment.PORT = "4200";
  put(f.repo, p, JSON.stringify(d));
  const r = f.check();
  expect(r.status, r.stdout + r.stderr).toBe(1);
  expect(r.stderr).toContain("frozen service field changed");
});

it("refuses even a trailing byte of ungenerated Compose data", () => {
  const f = setupRelease(),
    path = "deploy/compose/compose.yaml";
  put(f.repo, path, `${readFileSync(join(f.repo, path), "utf8")}\n`);
  const result = f.check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Compose file differs");
});

it("refuses a stale bootstrap image even when all service manifests are current", () => {
  const f = setupRelease(),
    path = "deploy/compose/compose.bundled.yaml";
  put(
    f.repo,
    path,
    readFileSync(join(f.repo, path), "utf8").replace("1".repeat(64), "a".repeat(64)),
  );
  const result = f.check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`Compose file differs from its inputs: ${path}`);
});
