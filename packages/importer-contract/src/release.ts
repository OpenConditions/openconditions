import { z } from "zod";
import { importerArtifactSchema } from "./artifact.js";
import { instantSchema, sha256Schema } from "./facts.js";
import { CAPABILITIES } from "./messages.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import type { SlotDescriptor } from "./slots.js";

/** How a release is written down. Another way of reading one is another format. */
export const RELEASE_FORMAT = "openconditions-importers/1";

/**
 * The most a release may hold. Every length is checked against these before
 * anything is allocated, stored or hashed for it.
 */
export const RELEASE_LIMITS = {
  manifestBytes: 8 * 1024 * 1024,
  /** Any one artifact or file. */
  contentBytes: 64 * 1024 * 1024,
  /** All of them together. */
  totalBytes: 512 * 1024 * 1024,
  /** Artifacts and files together. */
  contents: 4_000,
} as const;

/**
 * A path within a release: lower-case segments that neither start with a dot
 * nor leave the release, so two of them never name one file on any system.
 */
export const releasePathSchema = z
  .string()
  .max(200)
  .regex(/^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*$/);

/** What a file beside the artifacts is for. */
export const RELEASE_FILE_USES = ["catalogue", "resolver-snapshot", "notice"] as const;

/** Where the files of each use lie, and nothing else does. */
const DIRECTORY_OF: Readonly<Record<(typeof RELEASE_FILE_USES)[number], string>> = {
  catalogue: "feeds/",
  "resolver-snapshot": "snapshots/",
  notice: "notices/",
};

const slotKeySchema = z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/);

export const releaseFileSchema = z.strictObject({
  path: releasePathSchema,
  use: z.enum(RELEASE_FILE_USES),
  digest: sha256Schema,
  bytes: z.int().positive().max(RELEASE_LIMITS.contentBytes),
});

export type ReleaseFile = z.infer<typeof releaseFileSchema>;

/** Something an earlier release had and this one deliberately has not. */
const retirementSchema = z.strictObject({
  /** A feed's id, or a slot's key. */
  id: z.string().min(1).max(200),
  kind: z.enum(["feed", "slot"]),
  reason: z.string().min(1).max(500),
  replacement: z.string().max(200).optional(),
});

/** What the release was built from and with. Nothing in it depends on when or where. */
const provenanceSchema = z.strictObject({
  repository: z.url({ protocol: /^https$/ }),
  /** The commit; null for a build of a working tree, which is never published. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
  /** The digest of the lockfile the dependencies were installed from. */
  lockfile: sha256Schema,
  /** The tools whose version can change the bytes. */
  toolchain: z.record(z.string().max(40), z.string().max(80)),
});

/** The parts of a manifest a host reads first, to name what it lacks rather than a malformed field. */
const needsSchema = z.looseObject({
  format: z.string(),
  protocol: z.int(),
  capabilities: z.array(z.string()),
  model: z.string(),
});

/** The versions a host offers a release. */
export interface HostSupport {
  protocol: number;
  capabilities: readonly string[];
  model: string;
}

/**
 * One tested combination of readers, catalogue and data, and everything it
 * is made of by length and digest. The readers' state versions are with their
 * slots. Who published it is not in here: that is proved of its exact bytes.
 */
export const releaseManifestSchema = z
  .strictObject({
    format: z.literal(RELEASE_FORMAT),
    /** Counts the importer releases, apart from the versions of the services. */
    sequence: z.int().positive(),
    /** The importer protocol its readers speak. */
    protocol: z.literal(PROTOCOL_VERSION),
    /** What a host must be able to do to run all of it. */
    capabilities: z.array(z.enum(CAPABILITIES)),
    /** The version of the data model its readers write. */
    model: z.string().regex(/^\d+\.\d+\.\d+$/),
    artifacts: z.array(importerArtifactSchema).min(1),
    files: z.array(releaseFileSchema),
    /** What each slot agrees on with the host, as its descriptor says; see {@link slotAgreement}. */
    slots: z.record(slotKeySchema, z.record(z.string(), z.json())),
    retirements: z.array(retirementSchema),
    provenance: provenanceSchema,
  })
  .superRefine((release, ctx) => {
    for (const message of releaseIssues(release)) ctx.addIssue({ code: "custom", message });
  });

export type ReleaseManifest = z.infer<typeof releaseManifestSchema>;

/** Where an artifact lies within its release. */
export const artifactPath = (artifact: { file: string }): string => `importers/${artifact.file}`;

/** Everything a release is made of, by its path. */
export function releaseContents(
  release: Pick<ReleaseManifest, "artifacts" | "files">,
): { path: string; digest: string; bytes: number }[] {
  return [
    ...release.artifacts.map((a) => ({ path: artifactPath(a), digest: a.digest, bytes: a.bytes })),
    ...release.files.map(({ path, digest, bytes }) => ({ path, digest, bytes })),
  ];
}

const repeated = (values: readonly string[]): string[] => [
  ...new Set(values.filter((value, at) => values.indexOf(value) !== at)),
];

/** The contradictions within a manifest whose fields are each well-formed. */
function releaseIssues(release: Omit<ReleaseManifest, "format" | "protocol">): string[] {
  const contents = releaseContents(release);
  const issues = repeated(contents.map(({ path }) => path)).map(
    (path) => `the path ${path} is listed twice`,
  );
  const total = contents.reduce((sum, { bytes }) => sum + bytes, 0);
  if (contents.length > RELEASE_LIMITS.contents) issues.push("it lists too many files");
  if (total > RELEASE_LIMITS.totalBytes) issues.push("its files are too large together");
  for (const { path, bytes } of contents) {
    if (bytes > RELEASE_LIMITS.contentBytes) issues.push(`${path} is too large`);
  }

  for (const { path, use } of release.files) {
    if (!path.startsWith(DIRECTORY_OF[use])) issues.push(`${path} is no place for a ${use}`);
  }

  // A family runs one way: as one file for Node, or as an executable for each platform.
  const targets = release.artifacts.map((a) =>
    a.target === "node" ? a.family : `${a.family} for ${a.platform}`,
  );
  const natives = new Set(release.artifacts.filter((a) => a.target === "native").map(familyOf));
  for (const twice of [
    ...repeated(targets),
    ...release.artifacts.filter((a) => a.target === "node" && natives.has(a.family)).map(familyOf),
  ]) {
    issues.push(`the family ${twice} is listed twice`);
  }
  const owners = new Map<string, string>();
  for (const artifact of release.artifacts) {
    for (const key of [...artifact.slots.map(({ slot }) => slot), ...(artifact.auxiliary ?? [])]) {
      const owner = owners.get(key) ?? artifact.family;
      owners.set(key, owner);
      if (owner !== artifact.family) {
        issues.push(`${key} belongs to both ${owner} and ${artifact.family}`);
      }
    }
    for (const key of repeated(artifact.slots.map(({ slot }) => slot))) {
      issues.push(`${artifact.family} lists ${key} twice`);
    }
    for (const { slot, state } of artifact.slots) {
      if (!Object.hasOwn(release.slots, slot)) issues.push(`the slot ${slot} is not described`);
      if (state && !state.reads.includes(state.version)) {
        issues.push(`${slot} does not read the state it writes`);
      }
    }
    const missing = artifact.capabilities.filter((c) => !release.capabilities.includes(c));
    if (missing.length > 0) issues.push(`${artifact.family} needs ${missing.join(", ")} unsaid`);
  }
  return issues;
}

const familyOf = ({ family }: { family: string }) => family;

/** A release this host cannot run, and what it would take. */
export class UnsupportedRelease extends Error {}

/**
 * Reads the exact bytes of a manifest. Throws {@link UnsupportedRelease} for
 * one that needs more than the host has, and an ordinary error for one that is
 * malformed or contradicts itself.
 */
export function parseRelease(bytes: Uint8Array, host: HostSupport): ReleaseManifest {
  if (bytes.byteLength > RELEASE_LIMITS.manifestBytes) {
    throw new Error("the release manifest is too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("the release manifest is no JSON");
  }
  const needs = needsSchema.safeParse(value);
  if (needs.success) {
    const lacks = missingSupport(needs.data, host);
    if (lacks !== undefined) throw new UnsupportedRelease(lacks);
  }
  const release = releaseManifestSchema.safeParse(value);
  if (release.success) return release.data;
  const [issue] = release.error.issues;
  throw new Error(
    `the release manifest is malformed at ${issue?.path.join(".") || "its root"}: ${issue?.message}`,
  );
}

function missingSupport(needs: z.infer<typeof needsSchema>, host: HostSupport): string | undefined {
  if (needs.format !== RELEASE_FORMAT) return `the release is written in ${needs.format}`;
  if (needs.protocol !== host.protocol) {
    return `its importers speak protocol ${needs.protocol}, this service ${host.protocol}`;
  }
  const missing = needs.capabilities.filter((c) => !host.capabilities.includes(c));
  if (missing.length > 0)
    return `its importers need ${missing.join(", ")}, which this service lacks`;
  // Records of another minor version may hold what the service would refuse or misread.
  if (minorOf(needs.model) !== minorOf(host.model)) {
    return `its importers write model ${needs.model}, this service stores ${host.model}`;
  }
  return undefined;
}

const minorOf = (version: string) => version.split(".").slice(0, 2).join(".");

/**
 * The digests a publisher took back: releases, artifacts or files. Whatever
 * is made of one stops at once, wherever else it is listed.
 */
export const withdrawalsSchema = z.strictObject({
  withdrawn: z
    .array(
      z.strictObject({
        digest: sha256Schema,
        reason: z.string().min(1).max(500),
        at: instantSchema,
      }),
    )
    .max(10_000),
});

export type Withdrawal = z.infer<typeof withdrawalsSchema>["withdrawn"][number];

/**
 * What of a descriptor the host and a slot's reader both go by. The versions of
 * a slot's state are not among it: each reader says itself which it reads and writes.
 */
const AGREED = [
  "family",
  "target",
  "kind",
  "modes",
  "roles",
  "facts",
  "operations",
  "acquisition",
  "messageWindow",
  "credits",
  "sourceFormats",
  "sourceClock",
  "reparseUnchanged",
  "ordersReports",
  "delivery",
  "completeness",
  "transient",
  "claims",
] as const satisfies readonly (keyof SlotDescriptor)[];

/**
 * The part of a slot's descriptor its reader was built against: what it is
 * given, may ask for and has to answer. A host describes a slot itself, and
 * runs no reader that was built against another description.
 */
export function slotAgreement(slot: SlotDescriptor): ReleaseManifest["slots"][string] {
  const entries = AGREED.flatMap((key) => (slot[key] === undefined ? [] : [[key, slot[key]]]));
  // The one member of a state the host itself looks for: it empties the documents under it.
  const { documents } = slot.state ?? {};
  return JSON.parse(
    JSON.stringify({ ...Object.fromEntries(entries), documents }),
  ) as ReleaseManifest["slots"][string];
}
