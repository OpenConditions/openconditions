import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { integrationArtifactUrl } from "./write-archive-index.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The services built from this repository's images; federation keeps its published one. */
const REHEARSED_SERVICES = ["ingest", "ingest-heavy", "contributions-api"];
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;

function httpsUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error(`${name} is not a URL: ${value}`);
  }
  if (url.protocol !== "https:" || value.endsWith("/"))
    throw Error(`${name} must be an https URL without a trailing slash: ${value}`);
  return value;
}

/** The service manifest with its container pointed at a rehearsal image; nothing else changes. */
export function rehearsalServiceManifest(manifest, image) {
  if (typeof image.repository !== "string" || !image.repository)
    throw Error("The image repository is empty");
  if (typeof image.tag !== "string" || !image.tag) throw Error("The image tag is empty");
  if (!DIGEST.test(image.digest)) throw Error(`Not an image digest: ${image.digest}`);
  return {
    ...manifest,
    container: {
      ...manifest.container,
      image: image.repository,
      tag: image.tag,
      digest: image.digest,
    },
  };
}

/**
 * The extension manifest with every service taken from the rehearsal commit
 * and every integration from its archive under the rehearsal release.
 */
export function rehearsalExtensionManifest(extension, o) {
  const repo = httpsUrl(o.repo, "The repository");
  const releaseBase = httpsUrl(o.releaseBase, "The release base");
  if (!COMMIT.test(o.ref)) throw Error(`The ref must be a full commit SHA: ${o.ref}`);
  return {
    ...extension,
    services: extension.services.map((service) => ({ ...service, repo, ref: o.ref })),
    integrations: extension.integrations.map((integration) => {
      const archive = Object.hasOwn(o.archives, integration.id)
        ? o.archives[integration.id]
        : undefined;
      if (!archive || !SHA256.test(archive.sha256))
        throw Error(`The archive index has no SHA-256 for ${integration.id}`);
      return {
        ...integration,
        artifact: integrationArtifactUrl(releaseBase, integration.id),
        sha256: archive.sha256,
      };
    }),
  };
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

function required(values, names) {
  for (const name of names) if (!values[name]) throw Error(`--${name} is required`);
}

function services(args) {
  const { values } = parseArgs({
    args,
    options: {
      "image-prefix": { type: "string" },
      tag: { type: "string" },
      digests: { type: "string" },
    },
    strict: true,
  });
  required(values, ["image-prefix", "tag", "digests"]);
  const digests = readJson(values.digests);
  // Every manifest is built before any is written, so a bad input leaves none rewritten.
  const outputs = REHEARSED_SERVICES.map((service) => {
    // Heavy ingest runs the ingest image.
    const image = service === "ingest-heavy" ? "ingest" : service;
    const path = join(root, "services", service, "service.json");
    const manifest = rehearsalServiceManifest(readJson(path), {
      repository: `${values["image-prefix"]}/${image}`,
      tag: values.tag,
      digest: Object.hasOwn(digests, image) ? digests[image] : undefined,
    });
    return [path, manifest];
  });
  for (const [path, manifest] of outputs) writeJson(path, manifest);
}

function extension(args) {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: "string" },
      ref: { type: "string" },
      "release-base": { type: "string" },
      archives: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });
  required(values, ["repo", "ref", "release-base", "archives", "out"]);
  const index = readJson(values.archives);
  if (!index || typeof index.archives !== "object" || index.archives === null)
    throw Error("The archive index has no archives");
  writeJson(
    values.out,
    rehearsalExtensionManifest(readJson(join(root, "extension.json")), {
      repo: values.repo,
      ref: values.ref,
      releaseBase: values["release-base"],
      archives: index.archives,
    }),
  );
}

// Node resolves the module through symlinks (macOS's /var is one), the argument may not.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "services") services(args);
    else if (command === "extension") extension(args);
    else throw Error("Usage: rehearsal-manifest.mjs services|extension <options>");
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
