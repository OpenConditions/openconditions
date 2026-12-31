import { createHash } from "node:crypto";
import {
  type DecodeMode,
  type Facts,
  type InvocationInput,
  type InvocationLimits,
  recordClassesOf,
  type SkipCounts,
  type SlotDescriptor,
  type SnapshotInspection,
  slotKey,
} from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  type DecodedRecords,
  type HeldPayload,
  maxFeedBytes,
  readerFeed,
  type SlotState,
} from "@openconditions/ingest-framework";
import { domainOf, slotOf } from "../domains.js";
import { assertSlotFormat } from "../source-formats.js";
import type { InputBody } from "./child-process.js";
import type { ImporterRunner } from "./runner.js";

/**
 * A reference table or status index as the artifact that made it wrote it: the
 * host keeps the bytes and never reads them. Only that same artifact is handed
 * them back.
 */
export interface Compiled {
  digest: string;
  data: Buffer;
  /** The digest of the artifact that made it. */
  importer: string;
}

/** A document read as it arrives, instead of a payload held whole. */
interface StreamedDocument {
  body: InputBody;
  gzip: boolean;
  /** The URL with credentials scrubbed. */
  url: string;
}

/** What one decode reads and what the host knows about it. */
export interface DecodeRequest {
  feed: CatalogFeed;
  mode: DecodeMode;
  /** Everything the host could tell the reader; the slot is given what it declares. */
  facts: Facts;
  /** Each role's payloads; none for a decode that reads a `document`. */
  payloads?: Readonly<Record<string, readonly HeldPayload[]>>;
  /** The document of a `stream` or `reference` decode. */
  document?: StreamedDocument;
  /** The role and decoder of a `reference` decode. */
  table?: { role: string; decoder: string };
  /** The compiled tables of the reference roles. */
  reference?: Readonly<Record<string, { decoder: string; table: Compiled }>>;
  /** The index of the last full decode, for `status`. */
  statusIndex?: Compiled;
  /** The slot's state and the revision a proposal replaces. */
  state?: SlotState & { revision: string };
  /** Someone is waiting for the answer. */
  interactive?: boolean;
  signal?: AbortSignal;
}

export interface DecodeResult {
  output: DecodedRecords;
  /** What the reader left unread, by reason. */
  skipped: SkipCounts;
  inspection?: SnapshotInspection;
  statusIndex?: Compiled;
  /** The table of a `reference` decode. */
  reference?: Compiled;
  state?: SlotState & { base?: string };
}

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The facts a slot is given; throws when the host has none it requires. */
export function factsFor(slot: SlotDescriptor, facts: Facts, mode: DecodeMode): Facts {
  const given: Record<string, unknown> = { fetchedAt: facts.fetchedAt };
  if (mode === "cell") {
    if (facts.cell === undefined) throw new Error(`${slot.id}: a cell read names its cell`);
    given["cell"] = facts.cell;
  }
  for (const [name, need] of Object.entries(slot.facts ?? {})) {
    const value = facts[name as keyof Facts];
    if (value !== undefined) given[name] = value;
    else if (need === "required" && mode !== "reference") {
      throw new Error(`${slot.id}: its reader needs the fact ${name}`);
    }
  }
  return given as unknown as Facts;
}

/** The ceilings of an invocation, with what its descriptor sets for itself. */
export function limitsOf({ limits }: { limits?: Partial<InvocationLimits> }): InvocationLimits {
  const feedBytes = maxFeedBytes();
  return {
    inputBytes: feedBytes,
    decodedBytes: feedBytes,
    outputBytes: 1024 * 1024 * 1024,
    records: 5_000_000,
    artifactBytes: 256 * 1024 * 1024,
    ...limits,
  };
}

/** How far a compressed input whose decoded size the host does not know may expand. */
const EXPANSION = 8;

/** The digest of the artifact that would decode a feed now: what its compiled inputs must be of. */
export async function importerOf(runner: ImporterRunner, feed: CatalogFeed): Promise<string> {
  const { family } = slotOf(feed);
  return (await runner.artifact(`${feed.domain}/${family}`)).digest;
}

/**
 * Decodes one feed's payloads with its slot's installed reader and holds the
 * answer to what the slot declares: its record classes and the source formats
 * its records may name. Throws, with nothing of the answer kept, on any
 * failure of the reader, its child or the check.
 */
export async function decode(
  runner: ImporterRunner,
  request: DecodeRequest,
): Promise<DecodeResult> {
  const { feed, mode } = request;
  const slot = slotOf(feed);
  const domain = domainOf(feed);
  const key = slotKey(domain.id, slot.id);
  const declared =
    mode === "reference"
      ? Object.values(slot.roles).some((role) =>
          role.decoders?.includes(request.table?.decoder ?? ""),
        )
      : slot.modes.includes(mode);
  if (!declared) throw new Error(`feed ${feed.id}: format ${slot.id} has no ${mode} decode`);
  const refusal = domain.refuseFeed?.(feed);
  if (refusal !== undefined) throw new Error(refusal);
  const facts = factsFor(slot, request.facts, mode);

  const artifact = await runner.artifact(`${domain.id}/${slot.family}`);
  const served = artifact.slots.find((s) => s.slot === key);
  if (
    !served?.modes.includes(mode) ||
    (request.table && !served.decoders.includes(request.table.decoder))
  ) {
    throw new Error(`the importer ${artifact.family} does not serve ${key} in ${mode} mode`);
  }

  const inputs: InvocationInput[] = [];
  const bodies: InputBody[] = [];
  const hold = (
    data: Buffer,
    input: Pick<InvocationInput, "role" | "use" | "encoding"> & {
      decoder?: string;
      digest?: string;
      decodedBytes?: number;
    },
  ) => {
    inputs.push({ digest: sha256(data), ...input, delivery: "held", bytes: data.length });
    bodies.push(data);
  };
  /** About what the inputs take decoded. */
  let bytes = 0;
  for (const [role, payloads] of Object.entries(request.payloads ?? {})) {
    for (const payload of payloads) {
      bytes += payload.bytes;
      hold(payload.data, {
        role,
        use: "payload",
        encoding: payload.gzipped ? "gzip" : "identity",
        decodedBytes: payload.bytes,
      });
    }
  }
  const { document, table, reference = {}, statusIndex, state } = request;
  if (document !== undefined) {
    const input = {
      role: table?.role ?? "main",
      use: "payload",
      encoding: document.gzip ? "gzip" : "identity",
      url: document.url,
      ...(table ? { decoder: table.decoder } : {}),
    } as const;
    if (Buffer.isBuffer(document.body)) {
      bytes += document.body.length * (document.gzip ? EXPANSION : 1);
      hold(document.body, input);
    } else {
      // Its size shows only as it arrives.
      bytes = Number.POSITIVE_INFINITY;
      inputs.push({ ...input, delivery: "stream" });
      bodies.push(document.body);
    }
  }
  const compiled = ({ digest, data, importer }: Compiled, input: Parameters<typeof hold>[1]) => {
    if (importer !== artifact.digest) {
      throw new Error(`the importer ${artifact.family} was replaced during the poll`);
    }
    bytes += data.length * EXPANSION;
    hold(data, { ...input, digest });
  };
  for (const [role, { decoder, table: held }] of Object.entries(reference)) {
    compiled(held, { role, use: "reference", decoder, encoding: "gzip" });
  }
  if (statusIndex !== undefined) {
    compiled(statusIndex, { role: "main", use: "status-index", encoding: "gzip" });
  }
  if (state !== undefined) {
    hold(Buffer.from(state.data), { role: "main", use: "state", encoding: "identity" });
  }

  const { done, records, artifacts } = await runner.run(artifact, {
    lane: slot.lane ?? "small",
    bytes,
    invoke: {
      type: "invoke",
      slot: key,
      operation: "decode",
      mode,
      roles: document === undefined ? Object.keys(request.payloads ?? {}) : [table?.role ?? "main"],
      ...(table ? { decoder: table.decoder } : {}),
      feed: { ...readerFeed(feed, domain) },
      facts,
      inputs,
      ...(state ? { state: { version: state.version, revision: state.revision } } : {}),
      limits: limitsOf(slot),
    },
    bodies,
    classes: mode === "reference" ? new Set() : recordClassesOf(slot),
    ...(request.interactive ? { interactive: true } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  });

  const { revisions, items: _, ...output } = records;
  for (const drafts of Object.values(output)) {
    for (const draft of drafts) {
      const { sourceFormat } = (draft["provenance"] ?? {}) as { sourceFormat?: unknown };
      assertSlotFormat(feed, sourceFormat);
    }
  }
  const kept = (name: string): Compiled | undefined => {
    const artifactOf = artifacts.get(name);
    return artifactOf === undefined ? undefined : { ...artifactOf, importer: artifact.digest };
  };
  const index = kept("status-index");
  const compiledTable = kept("reference");
  const proposed = artifacts.get("state");
  return {
    output: {
      ...done.facts,
      ...output,
      ...(revisions.length > 0
        ? {
            observationRevisions: revisions as unknown as NonNullable<
              DecodedRecords["observationRevisions"]
            >,
          }
        : {}),
    },
    skipped: done.skips,
    ...(done.inspection ? { inspection: done.inspection } : {}),
    ...(index ? { statusIndex: index } : {}),
    ...(compiledTable ? { reference: compiledTable } : {}),
    ...(done.state && proposed ? { state: { ...done.state, data: proposed.data } } : {}),
  };
}
