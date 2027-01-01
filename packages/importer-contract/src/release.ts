import { z } from "zod";
import { importerArtifactSchema } from "./artifact.js";
import { instantSchema, sha256Schema, slotKeySchema } from "./facts.js";
import { decodeJson } from "./json.js";
import { CAPABILITIES } from "./messages.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import type { AuxiliaryDescriptor, SlotDescriptor, StateDescriptor } from "./slots.js";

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

/** The only choices a release can make for a new ordinary snapshot reader. */
const ordinarySchema = z.strictObject({
  slot: z
    .string()
    .max(105)
    .regex(/^[a-z][a-z0-9-]{0,39}\/[a-z0-9]+(?:-[a-z0-9]+)*$/),
  products: z
    .array(
      z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9-]*$/),
    )
    .min(1)
    .max(16),
});

/** What a host and a reader have to have alike of one descriptor. */
const agreementSchema = z.record(z.string(), z.json());

export type Agreement = z.infer<typeof agreementSchema>;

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
  reason: z.string().max(500).regex(/\S/),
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

/** An exact Core patch and the execution and database revisions it was tested with. */
export const hostPairSchema = z.strictObject({
  core: z
    .string()
    .max(40)
    .regex(/^\d+\.\d+\.\d+$/),
  execution: z
    .string()
    .max(40)
    .regex(/^x[1-9]\d*$/),
  schema: z.int().positive(),
});

export type HostPair = z.infer<typeof hostPairSchema>;

export const hostKey = ({ core, execution, schema }: HostPair) =>
  `Core ${core}, execution ${execution}, schema ${schema}`;

/** The versions a host offers a release. */
export interface HostSupport {
  pair: HostPair;
  /** Earlier immutable releases requalified by this host after publication. */
  testedPin?(bytes: Uint8Array): boolean;
  /** What this host cannot serve, even for a release tested on this version. */
  readerMismatch?(release: ReleaseManifest): string | undefined;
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
    testedHosts: z.array(hostPairSchema).min(1).max(32),
    /** The importer protocol its readers speak. */
    protocol: z.literal(PROTOCOL_VERSION),
    /** What a host must be able to do to run all of it. */
    capabilities: z.array(z.enum(CAPABILITIES)),
    /** The version of the data model its readers write. */
    model: z.string().regex(/^\d+\.\d+\.\d+$/),
    artifacts: z.array(importerArtifactSchema).min(1),
    files: z.array(releaseFileSchema),
    /** All feed identities, including disabled sources and resolved children. */
    feedIds: z.array(z.string().min(1).max(200)).max(50000),
    /** What each slot agrees on with the host, as its descriptor says; see {@link slotAgreement}. */
    slots: z.record(slotKeySchema, agreementSchema),
    ordinary: z.array(ordinarySchema).max(256),
    /** The same of each auxiliary operation; see {@link auxiliaryAgreement}. */
    auxiliary: z.record(slotKeySchema, agreementSchema),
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
  if (new Set(release.feedIds).size !== release.feedIds.length)
    issues.push("the release lists a feed twice");
  for (const key of repeated(release.testedHosts.map(hostKey)))
    issues.push(`${key} is listed twice`);
  for (const key of repeated(release.ordinary.map(({ slot }) => slot)))
    issues.push(`ordinary slot ${key} is listed twice`);
  for (const { slot, products } of release.ordinary) {
    const reader = release.artifacts.find((a) => a.family === slot);
    const served = reader?.slots[0];
    const modes = served?.modes.join();
    const status = modes === "full,status";
    if (
      slot.slice(slot.indexOf("/") + 1).length > 64 ||
      repeated(products).length ||
      reader?.target !== "node" ||
      reader.auxiliary ||
      reader.slots.length !== 1 ||
      reader.capabilities.join() !== (status ? "status" : "") ||
      served?.slot !== slot ||
      served.plan ||
      served.state ||
      served.decoders.length ||
      (!status && modes !== "full") ||
      JSON.stringify(release.slots[slot]?.["modes"]) !== JSON.stringify(served.modes)
    ) {
      issues.push(`${slot} needs distinct products and its own ordinary full reader`);
    }
  }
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
    for (const key of artifact.auxiliary ?? []) {
      if (!Object.hasOwn(release.auxiliary, key)) issues.push(`${key} is not described`);
    }
    for (const { slot, state, plan } of artifact.slots) {
      const described = Object.hasOwn(release.slots, slot) ? release.slots[slot] : undefined;
      if (described === undefined) issues.push(`the slot ${slot} is not described`);
      else {
        if ((state !== undefined) !== Object.hasOwn(described, "state")) {
          issues.push(`${slot} keeps a state that is not described, or the reverse`);
        }
        if (plan !== Object.hasOwn(described, "acquisition")) {
          issues.push(`${slot} plans requests that are not described, or the reverse`);
        }
      }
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
    value = decodeJson(bytes);
  } catch {
    throw new Error("the release manifest is no JSON");
  }
  const needs = needsSchema.safeParse(value);
  if (needs.success) {
    const lacks = missingSupport(needs.data, host);
    if (lacks !== undefined) throw new UnsupportedRelease(lacks);
  }
  const release = releaseManifestSchema.safeParse(value);
  if (release.success) {
    const key = hostKey(host.pair);
    if (
      !release.data.testedHosts.some((pair) => hostKey(pair) === key) &&
      !host.testedPin?.(bytes)
    ) {
      throw new UnsupportedRelease(`release ${release.data.sequence} was not tested with ${key}`);
    }
    const mismatch = host.readerMismatch?.(release.data);
    if (mismatch) throw new UnsupportedRelease(mismatch);
    return release.data;
  }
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

type Reasons<T> = Readonly<Partial<Record<keyof Required<T>, string>>>;

/**
 * What a reader may have been built against another value of, each with why.
 * Everything else a slot states binds both sides, a field added later
 * included: what a record's absence means, what is kept, what is published only
 * as a whole, and what the limits are.
 */
export const SLOT_MAY_DIFFER_IN = {
  id: "the agreement is listed under it",
  products: "which feeds may carry a format is the catalogue's to say",
  lane: "where a decode runs is the host's affair",
} as const satisfies Reasons<SlotDescriptor>;

/** As {@link SLOT_MAY_DIFFER_IN}, of the state a slot keeps. */
export const STATE_MAY_DIFFER_IN = {
  version: "the reader says itself which version it writes, and the host whether it takes it",
  reads: "the reader says itself which versions it reads",
} as const satisfies Reasons<StateDescriptor>;

/** As {@link SLOT_MAY_DIFFER_IN}, of an auxiliary operation. */
export const AUXILIARY_MAY_DIFFER_IN = {
  id: "the agreement is listed under it",
  item: "the host holds every item to its own description, and refuses the answer over one",
} as const satisfies Reasons<AuxiliaryDescriptor>;

const without = (value: object, left: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(left, key)));

/** As it is written in a manifest: no member that is undefined. */
const written = (value: object): Agreement => JSON.parse(JSON.stringify(value)) as Agreement;

/**
 * The part of a slot's descriptor its reader was built against: what it is
 * given, may ask for and has to answer, and what becomes of the answer. A host
 * describes a slot itself, and runs no reader that was built against another
 * description.
 */
export function slotAgreement({ state, ...slot }: SlotDescriptor): Agreement {
  return written({
    ...without(slot, SLOT_MAY_DIFFER_IN),
    ...(state ? { state: without(state, STATE_MAY_DIFFER_IN) } : {}),
  });
}

/** The same of an auxiliary operation. */
export const auxiliaryAgreement = (operation: AuxiliaryDescriptor): Agreement =>
  written(without(operation, AUXILIARY_MAY_DIFFER_IN));
