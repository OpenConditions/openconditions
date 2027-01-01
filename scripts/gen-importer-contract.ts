import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  childMessageSchema,
  hostMessageSchema,
  PROTOCOL_VERSION,
  releaseManifestSchema,
} from "@openconditions/importer-contract";
import { z } from "zod";
import { rustContract } from "./lib/importer-contract-rust.js";
import { INSTANTS } from "./lib/importer-instants.js";
import { messageCorpus } from "./lib/importer-messages.js";
import { EXCHANGE, PROBE, VECTORS } from "./lib/importer-vectors.js";

/**
 * What an implementation in another language builds on: the JSON Schemas of
 * the importer protocol's messages and of the release manifest, the byte
 * vectors with their index, the changes of each message it has to take or
 * refuse and the instants it has to read, and the checks of the Rust one.
 * `--write` regenerates them; without it the script lists stale files and
 * exits 1.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CONTRACT = "packages/importer-contract";
const DIRECTORIES = [`${CONTRACT}/schema`, `${CONTRACT}/vectors`];
const RUST = "importers/protocol/src/contract.rs";

const SCHEMAS = {
  "host-message": hostMessageSchema,
  "child-message": childMessageSchema,
  "release-manifest": releaseManifestSchema,
};

const jsonSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, {
    unrepresentable: "any",
    override: ({ zodSchema, jsonSchema }) => {
      // The one custom check: an object whose members the host validates.
      if (zodSchema instanceof z.ZodCustom) jsonSchema.type = "object";
    },
  });

/** A list with each item on a line of its own. */
const lines = (items: readonly unknown[]) =>
  `[\n${items.map((item) => JSON.stringify(item)).join(",\n")}\n]`;

/** Every generated file by its path in the repository. */
export function renderImporterContract(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const json = (path: string, value: unknown) =>
    files.set(`${CONTRACT}/${path}`, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    json(`schema/${name}.v${PROTOCOL_VERSION}.schema.json`, jsonSchema(schema));
  }
  files.set(
    RUST,
    Buffer.from(
      rustContract({
        HOST_MESSAGE: jsonSchema(hostMessageSchema),
        CHILD_MESSAGE: jsonSchema(childMessageSchema),
      }),
    ),
  );
  const { messages, changes } = messageCorpus();
  files.set(
    `${CONTRACT}/vectors/messages.json`,
    Buffer.from(`{"messages":${lines(messages)},"changes":${lines(changes)}}\n`),
  );
  files.set(`${CONTRACT}/vectors/instants.json`, Buffer.from(`${lines(INSTANTS)}\n`));
  json("vectors/index.json", {
    protocol: PROTOCOL_VERSION,
    exchange: EXCHANGE,
    probe: PROBE,
    cases: VECTORS.map(({ bytes: _, ...entry }) => ({ ...entry, file: `${entry.name}.bin` })),
  });
  for (const { name, bytes } of VECTORS) files.set(`${CONTRACT}/vectors/${name}.bin`, bytes);
  return files;
}

function committed(root: string): string[] {
  return DIRECTORIES.flatMap((directory) => {
    try {
      return readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)));
    } catch {
      return [];
    }
  });
}

/** The generated files whose committed content differs, and committed ones no longer generated. */
export function staleImporterContract(root = ROOT): string[] {
  const rendered = renderImporterContract();
  const stale = committed(root).filter((path) => !rendered.has(path));
  for (const [path, content] of rendered) {
    let current: Buffer | undefined;
    try {
      current = readFileSync(join(root, path));
    } catch {
      current = undefined;
    }
    if (current === undefined || !current.equals(content)) stale.push(path);
  }
  return stale.sort();
}

function write(root = ROOT): void {
  for (const directory of DIRECTORIES) {
    rmSync(join(root, directory), { recursive: true, force: true });
  }
  for (const [path, content] of renderImporterContract()) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    write();
    console.log("✓ importer contract written");
  } else {
    const stale = staleImporterContract();
    if (stale.length > 0) {
      console.error(
        `✗ stale importer contract files (run pnpm gen:importer-contract):\n  ${stale.join("\n  ")}`,
      );
      process.exit(1);
    }
    console.log("✓ importer contract up to date");
  }
}
