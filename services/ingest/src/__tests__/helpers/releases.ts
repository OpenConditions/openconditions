/** Importer releases and publishers of a test's own. No key here outlives its test. */
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  artifactPath,
  CAPABILITIES,
  capabilitiesOf,
  type ImporterArtifact,
  PROTOCOL_VERSION,
  RELEASE_FORMAT,
  type ReleaseManifest,
  releaseManifestSchema,
  type ServedSlot,
  type SlotDescriptor,
  slotAgreement,
  type Withdrawal,
} from "@openconditions/importer-contract";
import { MODEL_VERSION } from "@openconditions/model";
import type postgres from "postgres";
import { expect } from "vitest";
import { createRoot, publish, signRoot } from "../../../tools/sign-release.js";
import { SLOTS, servedSlot } from "../../importers/registry.js";
import type { Bundle } from "../../releases/bundle.js";
import { HOST_SUPPORT, type Release, sha256 } from "../../releases/release.js";

/** A reader of a test's release: its bytes, and what its index entry says. */
export interface TestReader {
  family: string;
  code: Buffer;
  slots: ServedSlot[];
  auxiliary?: string[];
  platform?: "linux-arm64-static" | "linux-x64-static";
}

/** The slots of a family as its descriptors declare them, decoding whole payloads. */
export function servedBy(...keys: string[]): ServedSlot[] {
  return keys.map((slot) => servedSlot(slot, SLOTS.get(slot)!));
}

/** A release held in memory; `locate` says no artifact of it lies anywhere. */
export function memoryRelease(
  sequence: number,
  parts: {
    readers: readonly TestReader[];
    files?: Readonly<Record<string, string>>;
    over?: Partial<ReleaseManifest>;
  },
): Release & { contents: ReadonlyMap<string, Buffer> } {
  const contents = new Map<string, Buffer>();
  const artifacts = parts.readers.map(
    ({ family, code, slots, platform, auxiliary }): ImporterArtifact => {
      const name = family.replace("/", "-");
      const artifact = {
        family,
        file: platform ? `${name}.${platform}` : `${name}.mjs`,
        digest: sha256(code),
        bytes: code.length,
        capabilities: capabilitiesOf(slots, auxiliary),
        slots,
        data: [],
        ...(auxiliary ? { auxiliary } : {}),
        ...(platform ? { target: "native" as const, platform } : { target: "node" as const }),
      };
      contents.set(artifactPath(artifact), code);
      return artifact;
    },
  );
  const files = Object.entries(parts.files ?? {}).map(([path, text]) => {
    const bytes = Buffer.from(text);
    contents.set(path, bytes);
    const use = path.startsWith("snapshots/")
      ? "resolver-snapshot"
      : path.startsWith("notices/")
        ? "notice"
        : "catalogue";
    return { path, use, digest: sha256(bytes), bytes: bytes.length };
  });
  const served = parts.readers.flatMap(({ slots }) => slots.map(({ slot }) => slot));
  const manifest = {
    format: RELEASE_FORMAT,
    sequence,
    testedHosts: [HOST_SUPPORT.core],
    protocol: PROTOCOL_VERSION,
    capabilities: [...CAPABILITIES],
    model: MODEL_VERSION,
    artifacts,
    files,
    slots: Object.fromEntries(
      served.map((key) => [
        key,
        parts.over?.slots?.[key] ?? slotAgreement(SLOTS.get(key) as SlotDescriptor),
      ]),
    ),
    auxiliary: {},
    ordinary: [],
    feedIds: [],
    retirements: [],
    provenance: {
      repository: "https://github.com/OpenConditions/openconditions",
      commit: "0".repeat(40),
      lockfile: "0".repeat(64),
      toolchain: {},
    },
    ...parts.over,
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return {
    digest: sha256(bytes),
    // A publisher can offer a well-formed release this particular host cannot run.
    manifest: releaseManifestSchema.parse(manifest),
    bytes,
    contents,
    read: async (path) => {
      const found = contents.get(path);
      if (found === undefined) throw new Error(`the release has no ${path}`);
      return found;
    },
    locate: async () => {
      throw new Error("a release in memory runs nothing");
    },
  };
}

const newKey = (): KeyObject => generateKeyPairSync("ed25519").privateKey;

/** A publisher with keys of its own, which a test may rotate. */
export class TestPublisher {
  root = [newKey(), newKey(), newKey()];
  release = newKey();
  timestamp = newKey();
  readonly roots: Buffer[] = [];

  constructor(readonly name = "Test importers") {
    this.#newRoot(this.root.slice(0, 2));
  }

  /** The root a deployment is given. */
  get trustRoot(): Buffer {
    return this.roots[0] as Buffer;
  }

  #newRoot(signers: readonly KeyObject[]): void {
    const unsigned = createRoot({
      publisher: this.name,
      version: this.roots.length + 1,
      root: { keys: this.root, threshold: 2 },
      release: this.release,
      timestamp: this.timestamp,
      now: new Date(),
      test: true,
    });
    this.roots.push(signers.reduce((root, key) => signRoot(root, key), unsigned));
  }

  /** Replaces the release key, or both keys, by a new root, signed by `signers` of the old one. */
  rotate(signers: readonly KeyObject[] = this.root.slice(0, 2), both = false): KeyObject {
    const retired = this.release;
    this.release = newKey();
    if (both) this.timestamp = newKey();
    this.#newRoot(signers);
    return retired;
  }

  publish(
    release: Release | undefined,
    opts: {
      previous?: Bundle;
      withdraw?: readonly Withdrawal[];
      now?: Date;
      releaseKey?: KeyObject;
    } = {},
  ): Promise<Bundle> {
    return publish({
      roots: this.roots,
      releaseKey: opts.releaseKey ?? this.release,
      timestampKey: this.timestamp,
      now: opts.now ?? new Date(),
      ...(opts.previous ? { previous: opts.previous } : {}),
      ...(opts.withdraw ? { withdraw: opts.withdraw } : {}),
      ...(release
        ? { release: { manifest: release.bytes, parsed: release.manifest, read: release.read } }
        : {}),
    });
  }
}

export async function damageStoredReader(sql: postgres.Sql, digest: string) {
  const damage = () => sql`UPDATE conditions.release_content
      SET data = ${Buffer.from("broken")} WHERE digest = ${digest}`;
  // Ordinary writes cannot store corrupt bytes. Simulate storage damage
  // in this disposable database to exercise the reader's independent check.
  await expect(damage()).rejects.toMatchObject({
    constraint_name: "release_content_digest_check",
  });
  await sql`ALTER TABLE conditions.release_content DROP CONSTRAINT release_content_digest_check`;
  expect((await damage()).count).toBe(1);
}
