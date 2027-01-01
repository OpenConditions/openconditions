import { CROWD_SOURCE_ID } from "@openconditions/core";
import { type EgressRecord, publicRecords } from "@openconditions/ingest-framework";
import {
  contentHash,
  federationEligible,
  type RecordClass,
  subjectKey,
} from "@openconditions/model";
import {
  asyncBufferFromFile,
  parquetMetadataAsync,
  parquetReadObjects,
  snappyUncompress,
} from "hyparquet";
import type { ColumnSource, Writer } from "hyparquet-writer";
import { geojsonToWkb, parquetWriteBuffer, parquetWriteRows } from "hyparquet-writer";

/** The parts of a stored model record the archive reads. */
export interface ArchivableRecord extends EgressRecord {
  id: string;
  class: RecordClass;
  kind: string;
  type?: string;
  subtype?: string;
  domain: string;
  temporality: string;
  canonicalId: string;
  revision: number;
  recordedAt: string;
  location: { geometry: unknown };
  provenance: EgressRecord["provenance"] & {
    origin: string;
    sourceId: string;
    accessMode: string;
    attribution: { provider: string; license: string; url?: string };
    privacy: { class: string };
    /** Set on a peer's copy: the instances it came through. */
    originChain?: unknown[];
  };
  freshness: { expiresAt?: string };
  tombstone?: unknown;
  evidence?: { state: string };
  [field: string]: unknown;
}

const LIVE_EVIDENCE = new Set(["corroborated", "externally_resolved"]);
const ENDED = new Set(["ended", "cancelled"]);

const after = (instant: unknown, now: string) =>
  instant === undefined || (typeof instant === "string" && Date.parse(instant) > Date.parse(now));

/** Whether a record is still what its class says is current: in effect, operating, unexpired. */
function current(r: ArchivableRecord, now: string): boolean {
  const validity = r["validity"] as { status: string; end?: string } | undefined;
  switch (r.class) {
    case "situation":
      return validity !== undefined && !ENDED.has(validity.status) && after(validity.end, now);
    case "offer":
      return validity !== undefined && after(validity.end, now);
    case "observation":
      return after(r["validUntil"], now);
    case "feature":
      return r["lifecycle"] !== "decommissioned";
  }
}

export interface ArchiveOptions {
  /** After a restore only these feeds answered in full in the export snapshot. */
  recovery?: { confirmed: ReadonlySet<string>; partial: boolean };
  /** Whether a source opted in to sharing its allow-listed extras (the source registry's `extrasFederate`). */
  federateExtras?: (sourceId: string) => boolean;
  /** Whether the records of an origin of a source are withheld from copies (`recordWithheld`). */
  withheld?: (sourceId: string, origin: string) => boolean;
  /** Whether a record was erased, whoever stored it since. */
  erased?: (record: ArchivableRecord) => boolean;
}

/**
 * The records the archive may mirror, in one class: records a peer could
 * receive (this instance's own — a peer's copy is that peer's to federate —
 * no on-demand answers, no fused rows, nothing of a source withheld from copies), not
 * tombstoned, current for their class, and — for crowd records
 * — corroborated or better and not yet decayed, as the federation's default
 * filter asks. Then the public projection: records whose licence is not
 * public out, reporters stripped, and a source's allow-listed extras
 * withheld unless `federateExtras` says the source shares them, as for a
 * peer. Pure: `now` is an input.
 */
export function publishedRecords<T extends ArchivableRecord>(
  cls: RecordClass,
  records: readonly T[],
  now: string,
  opts: ArchiveOptions = {},
): T[] {
  const kept = records.filter((r) => {
    if (r.class !== cls || !federationEligible(r) || r.tombstone !== undefined) return false;
    if ((r.provenance.originChain?.length ?? 0) > 0) return false;
    if (
      opts.recovery &&
      r.provenance.sourceId !== CROWD_SOURCE_ID &&
      !opts.recovery.confirmed.has(r.provenance.sourceId)
    )
      return false;
    if (opts.withheld?.(r.provenance.sourceId, r.provenance.origin)) return false;
    if (opts.erased?.(r)) return false;
    const crowd =
      r.provenance.origin === "crowd" || r.provenance.privacy.class === "crowd_pseudonym";
    if (
      crowd &&
      (!LIVE_EVIDENCE.has(r.evidence?.state ?? "") || !after(r.freshness.expiresAt, now))
    )
      return false;
    return current(r, now);
  });
  return publicRecords(kept).map((r) => {
    if (r["extras"] === undefined || opts.federateExtras?.(r.provenance.sourceId)) return r;
    const { extras: _extras, ...rest } = r;
    return (r.contentHash === undefined ? rest : { ...rest, contentHash: contentHash(rest) }) as T;
  });
}

type Column = {
  name: string;
  type: ColumnSource["type"];
  nullable?: boolean;
  get: (r: ArchivableRecord) => unknown;
};

const text = (value: unknown) =>
  Array.isArray(value) ? ((value[0] as { text?: string } | undefined)?.text ?? null) : null;
const iso = (value: unknown) => (typeof value === "string" ? value : null);

const COMMON: Column[] = [
  { name: "id", type: "STRING", get: (r) => r.id },
  { name: "canonical_id", type: "STRING", get: (r) => r.canonicalId },
  { name: "kind", type: "STRING", get: (r) => r.kind },
  { name: "type", type: "STRING", nullable: true, get: (r) => r.type ?? null },
  { name: "subtype", type: "STRING", nullable: true, get: (r) => r.subtype ?? null },
  { name: "domain", type: "STRING", get: (r) => r.domain },
  { name: "temporality", type: "STRING", get: (r) => r.temporality },
  { name: "source_id", type: "STRING", get: (r) => r.provenance.sourceId },
  { name: "origin", type: "STRING", get: (r) => r.provenance.origin },
  { name: "privacy_class", type: "STRING", get: (r) => r.provenance.privacy.class },
  { name: "evidence_state", type: "STRING", nullable: true, get: (r) => r.evidence?.state ?? null },
  { name: "attribution_provider", type: "STRING", get: (r) => r.provenance.attribution.provider },
  { name: "attribution_license", type: "STRING", get: (r) => r.provenance.attribution.license },
  {
    name: "attribution_url",
    type: "STRING",
    nullable: true,
    get: (r) => r.provenance.attribution.url ?? null,
  },
  { name: "revision", type: "INT32", get: (r) => r.revision },
  { name: "recorded_at", type: "STRING", get: (r) => r.recordedAt },
];

const validityColumns: Column[] = [
  {
    name: "valid_from",
    type: "STRING",
    nullable: true,
    get: (r) => iso((r["validity"] as { start?: string }).start),
  },
  {
    name: "valid_to",
    type: "STRING",
    nullable: true,
    get: (r) => iso((r["validity"] as { end?: string }).end),
  },
];

const resultOf = (r: ArchivableRecord) => r["result"] as Record<string, unknown>;
const phenomenon = (r: ArchivableRecord) =>
  r["phenomenonTime"] as { instant?: string; start?: string; end?: string };

/** The promoted columns of each class; the whole record rides along as JSON. */
const CLASS_COLUMNS: Record<RecordClass, Column[]> = {
  situation: [
    { name: "severity", type: "STRING", get: (r) => (r["severity"] as { label: string }).label },
    { name: "certainty", type: "STRING", get: (r) => r["certainty"] as string },
    {
      name: "validity_status",
      type: "STRING",
      get: (r) => (r["validity"] as { status: string }).status,
    },
    ...validityColumns,
    { name: "headline", type: "STRING", nullable: true, get: (r) => text(r["headline"]) },
  ],
  feature: [
    { name: "lifecycle", type: "STRING", get: (r) => r["lifecycle"] as string },
    { name: "name", type: "STRING", nullable: true, get: (r) => text(r["name"]) },
  ],
  observation: [
    { name: "property", type: "STRING", get: (r) => r["property"] as string },
    { name: "subject_key", type: "STRING", get: (r) => subjectKey(r as never) },
    { name: "result_type", type: "STRING", get: (r) => resultOf(r)["type"] as string },
    {
      name: "value_num",
      type: "DOUBLE",
      nullable: true,
      get: (r) => {
        const result = resultOf(r);
        if (typeof result["value"] === "number") return result["value"];
        return result["type"] === "money" ? Number(result["amount"]) : null;
      },
    },
    {
      name: "value_text",
      type: "STRING",
      nullable: true,
      get: (r) => {
        const value = resultOf(r)["value"];
        return typeof value === "string"
          ? value
          : typeof value === "boolean"
            ? String(value)
            : null;
      },
    },
    {
      name: "unit",
      type: "STRING",
      nullable: true,
      get: (r) => (resultOf(r)["unit"] ?? resultOf(r)["per"] ?? null) as string | null,
    },
    {
      name: "currency",
      type: "STRING",
      nullable: true,
      get: (r) => (resultOf(r)["currency"] ?? null) as string | null,
    },
    {
      name: "phenomenon_start",
      type: "STRING",
      get: (r) => (phenomenon(r).instant ?? phenomenon(r).start) as string,
    },
    {
      name: "phenomenon_end",
      type: "STRING",
      nullable: true,
      get: (r) => phenomenon(r).end ?? null,
    },
  ],
  offer: [
    { name: "subject_id", type: "STRING", get: (r) => (r["subject"] as { id: string }).id },
    {
      name: "component_key",
      type: "STRING",
      nullable: true,
      get: (r) => (r["subject"] as { componentKey?: string }).componentKey ?? null,
    },
    { name: "currency", type: "STRING", get: (r) => r["currency"] as string },
    ...validityColumns,
  ],
};

const TAIL: Column[] = [
  { name: "record", type: "STRING", get: (r) => JSON.stringify(r) },
  {
    name: "geometry",
    type: "BYTE_ARRAY",
    nullable: true,
    get: (r) => (r.location.geometry === null ? null : geojsonToWkb(r.location.geometry as never)),
  },
];

/** The columns of one class's archive file. */
export function recordArchiveColumns(cls: RecordClass): readonly Column[] {
  return [...COMMON, ...CLASS_COLUMNS[cls], ...TAIL];
}

const GEO_METADATA = {
  key: "geo",
  value: JSON.stringify({
    version: "1.0.0",
    primary_column: "geometry",
    // An empty list is GeoParquet's "any type"; listing them would mean buffering the export.
    columns: { geometry: { encoding: "WKB", geometry_types: [] } },
  }),
};

/** One class's published records as a GeoParquet buffer. */
export function recordArchiveBuffer(
  cls: RecordClass,
  records: readonly ArchivableRecord[],
  now: string,
  opts: ArchiveOptions = {},
): Uint8Array {
  const rows = publishedRecords(cls, records, now, opts);
  const columns = recordArchiveColumns(cls);
  const columnData: ColumnSource[] = columns.map((c) => ({
    name: c.name,
    type: c.type,
    nullable: c.nullable ?? false,
    data: rows.map(c.get),
  }));
  return new Uint8Array(
    parquetWriteBuffer({
      columnData,
      kvMetadata: archiveMetadata({ partial: opts.recovery?.partial }),
    }),
  );
}

/** The instant a file states its build began at, as `archive_file` notes it. */
const BUILT_AT = "openconditions:built_at";
/** Last withdrawal visible to the original build. Rewrites never advance it. */
const GENERATION = "openconditions:archive_generation";

/** The publishing choices in force at the original build, independent of later erasures. */
const AUTHORITY = "openconditions:archive_authority";
/** A later successful poll cannot fill a gap in an earlier file. */
const PARTIAL = "openconditions:archive_partial";

const ROW_GROUP_SIZE = 1000;

interface ArchiveMetadata {
  builtAt?: string;
  generation?: string;
  authority?: string;
  partial?: boolean;
}

function archiveMetadata({ builtAt, generation, authority, partial }: ArchiveMetadata) {
  return [
    GEO_METADATA,
    ...(builtAt === undefined ? [] : [{ key: BUILT_AT, value: builtAt }]),
    ...(generation === undefined ? [] : [{ key: GENERATION, value: generation }]),
    ...(authority === undefined ? [] : [{ key: AUTHORITY, value: authority }]),
    ...(partial ? [{ key: PARTIAL, value: "true" }] : []),
  ];
}

/** Writes rows already in a class's archive columns, one bounded row group at a time. */
async function writeArchiveRows(
  cls: RecordClass,
  rows: AsyncIterable<Record<string, unknown>>,
  writer: Writer,
  metadata: ArchiveMetadata,
): Promise<void> {
  await parquetWriteRows({
    writer,
    rows,
    columns: recordArchiveColumns(cls).map((c) => ({
      name: c.name,
      type: c.type,
      nullable: c.nullable ?? false,
    })),
    rowGroupSize: ROW_GROUP_SIZE,
    kvMetadata: archiveMetadata(metadata),
  });
}

const rowOf = (columns: readonly Column[], record: ArchivableRecord) =>
  Object.fromEntries(columns.map((c) => [c.name, c.get(record)]));

/**
 * Writes one class's archive file from a consistent paged snapshot, one
 * bounded row group at a time. Every class has its own file, because each
 * class has its own columns: an archive of everything is four files.
 */
export async function writeRecordArchive(
  cls: RecordClass,
  pages: AsyncIterable<readonly ArchivableRecord[]>,
  now: string,
  writer: Writer,
  opts: ArchiveOptions & { generation?: string; authority?: string } = {},
): Promise<void> {
  const columns = recordArchiveColumns(cls);
  async function* rows(): AsyncGenerator<Record<string, unknown>> {
    for await (const page of pages) {
      for (const record of publishedRecords(cls, page, now, opts)) {
        yield rowOf(columns, record);
      }
    }
  }
  await writeArchiveRows(cls, rows(), writer, {
    builtAt: now,
    generation: opts.generation,
    authority: opts.authority,
    partial: opts.recovery?.partial,
  });
}

/** The most rows a row group of an archive file read here may hold. */
export const ARCHIVE_READ_MAX_GROUP_ROWS = 10_000;

/** The most bytes a row group of an archive file read here may hold, uncompressed. */
export const ARCHIVE_READ_MAX_GROUP_BYTES = 256 * 1024 ** 2;

/**
 * The records of one class's archive file, a bounded row group at a time. A
 * file whose row groups say they are larger than this writer's bounds by far
 * (a file from elsewhere) is refused before any is read, and each read
 * decompresses no more than {@link ARCHIVE_READ_MAX_GROUP_BYTES} whatever the
 * file says: every page is checked against what is left before it is
 * allocated. A codec other than Snappy is not read at all.
 */
export async function* readRecordArchive(
  filePath: string,
): AsyncGenerator<Record<string, unknown>[]> {
  const file = await asyncBufferFromFile(filePath);
  const metadata = await parquetMetadataAsync(file);
  const max = BigInt(ARCHIVE_READ_MAX_GROUP_BYTES);
  const bounded = (n: bigint | undefined) => n !== undefined && n >= 0n && n <= max;
  let grouped = 0n;
  for (const group of metadata.row_groups) {
    const chunks = group.columns.map((c) => c.meta_data);
    if (
      group.num_rows < 0n ||
      group.num_rows > BigInt(ARCHIVE_READ_MAX_GROUP_ROWS) ||
      !bounded(group.total_byte_size) ||
      !chunks.every(
        (c) =>
          c?.codec === "SNAPPY" &&
          bounded(c.total_uncompressed_size) &&
          bounded(c.total_compressed_size),
      )
    ) {
      throw new RangeError(`a row group of ${group.num_rows} rows is larger than an archive's`);
    }
    grouped += group.num_rows;
  }
  if (grouped !== metadata.num_rows) {
    throw new RangeError(`the file states ${metadata.num_rows} rows, its row groups ${grouped}`);
  }
  const rows = Number(metadata.num_rows);
  for (let start = 0; start < rows; start += ROW_GROUP_SIZE) {
    let budget = ARCHIVE_READ_MAX_GROUP_BYTES;
    const page = await parquetReadObjects({
      file,
      metadata,
      columns: ["record"],
      rowStart: start,
      rowEnd: Math.min(start + ROW_GROUP_SIZE, rows),
      compressors: {
        SNAPPY: (input: Uint8Array, length: number) => {
          if (!Number.isSafeInteger(length) || length < 0 || length > budget) {
            throw new RangeError("a page decompresses to more than an archive's row group");
          }
          budget -= length;
          const output = new Uint8Array(length);
          snappyUncompress(input, output);
          return output;
        },
      },
    });
    yield page.map((row) => JSON.parse(row["record"] as string) as Record<string, unknown>);
  }
}

/** A row of a kept archive, as what was withdrawn since is matched against it. */
export interface ArchiveRow {
  sourceId: string;
  origin: string;
  /** The JSON text of its record. */
  record: string;
}

/** What becomes of a row: it goes, it stays as it was written, or its record is replaced. */
export type ArchiveRowFate = "drop" | "keep" | ArchivableRecord;

/** Read the original build time and publishing choices, even after a rewrite. */
export async function archiveBuild(filePath: string) {
  const { key_value_metadata: stated } = await parquetMetadataAsync(
    await asyncBufferFromFile(filePath),
  );
  return {
    builtAt: stated?.find(({ key }) => key === BUILT_AT)?.value,
    authority: stated?.find(({ key }) => key === AUTHORITY)?.value,
    partial: stated?.some(({ key, value }) => key === PARTIAL && value === "true") ?? false,
  };
}

/**
 * Rewrites one class's archive file as `fate` decides of each row (an erased
 * record, or one of a source withheld since, must not stay in a night's file
 * that is kept), copying every other row as it was written, a bounded row group
 * at a time. Returns how many rows went or changed; when none would, `writer` is
 * never asked for and nothing is written.
 */
export async function pruneRecordArchive(
  cls: RecordClass,
  filePath: string,
  fate: (row: ArchiveRow, generation: string | undefined) => ArchiveRowFate,
  writer: () => Writer,
): Promise<number> {
  const file = await asyncBufferFromFile(filePath);
  // The geometry is copied as the WKB bytes it was written as.
  const metadata = await parquetMetadataAsync(file, { geoparquet: false });
  const generation = metadata.key_value_metadata?.find(({ key }) => key === GENERATION)?.value;
  const total = Number(metadata.num_rows);
  const decide = (row: Record<string, unknown>) =>
    fate(
      {
        sourceId: row["source_id"] as string,
        origin: row["origin"] as string,
        record: row["record"] as string,
      },
      generation,
    );
  // A withdrawal of extras can replace every record. Keep just the first
  // affected group of decisions, then decide later rows as we write them.
  let first = 0;
  let decisions: ArchiveRowFate[] = [];
  for (; first < total; first += ROW_GROUP_SIZE) {
    const page = await parquetReadObjects({
      file,
      metadata,
      columns: ["source_id", "origin", "record"],
      rowStart: first,
      rowEnd: Math.min(first + ROW_GROUP_SIZE, total),
    });
    decisions = page.map(decide);
    if (decisions.some((change) => change !== "keep")) break;
  }
  if (first >= total) return 0;
  let changed = 0;
  const columns = recordArchiveColumns(cls);
  async function* rows(): AsyncGenerator<Record<string, unknown>> {
    for (let start = 0; start < total; start += ROW_GROUP_SIZE) {
      const page = await parquetReadObjects({
        file,
        metadata,
        rowStart: start,
        rowEnd: Math.min(start + ROW_GROUP_SIZE, total),
        // The string columns are annotated as such and still read as strings.
        geoparquet: false,
        utf8: false,
      });
      if (start < first) {
        yield* page;
        continue;
      }
      for (const [i, row] of page.entries()) {
        const change = decisions[i] ?? decide(row);
        if (change === "keep") yield row;
        else {
          changed++;
          if (change !== "drop") yield rowOf(columns, change);
        }
      }
      decisions = [];
    }
  }
  const build = await archiveBuild(filePath);
  await writeArchiveRows(cls, rows(), writer(), { ...build, generation });
  return changed;
}
