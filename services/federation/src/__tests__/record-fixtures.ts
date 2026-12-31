/**
 * Peer records and outbox pages for the inbox suites, and this instance's own
 * stored situations for the outbox suites. Test-only: no runtime module
 * imports this file.
 */
import { type RecordClass, sealRecord } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { publishSources, tombstoneRecords, writeRecord } from "@openconditions/storage";
import type postgres from "postgres";
import type { ArchiveFile, ArchiveManifest } from "../archive.js";

type Rec = Record<string, unknown>;

export const registry = productionRegistry();

/** A feed situation a peer sealed, as its outbox serves it. */
export function peerSituation(instanceId: string, local: string, revision = 1): Rec {
  const recordedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const sealed = sealRecord(
    registry,
    {
      id: `oc:situation:nl-ndw-events:${local}`,
      class: "situation",
      kind: "incident",
      type: "obstruction",
      temporality: "live",
      planned: false,
      certainty: "observed",
      severity: { label: "moderate", source: "derived" },
      validity: { status: "active", start: recordedAt },
      effects: [],
      details: { kind: "incident", v: 1 },
      location: {
        geometry: { type: "Point", coordinates: [5.1, 52.1] },
        extent: "point",
        geometryOrigin: "source",
        fuzziness: "exact",
      },
      provenance: {
        origin: "feed",
        sourceId: "nl-ndw-events",
        sourceFormat: "datex2",
        accessMode: "bulk",
        recordId: local,
        attribution: { provider: "NDW", license: "CC0-1.0" },
        privacy: { class: "authoritative" },
      },
      freshness: { fetchedAt: recordedAt },
    },
    { instanceId, revision, recordedAt },
  );
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
  return sealed.value as Rec;
}

/** An outbox page of record changes. */
export function pageOf(entries: { seq: number; txid: string; record: Rec }[]): Rec {
  return {
    type: "OrderedCollectionPage",
    partOf: "https://a.example.net/peer/outbox",
    highWaterMark: "0.0",
    orderedItems: entries.map(({ seq, txid, record }) => ({
      seq,
      txid,
      operation: "update",
      recordClass: record["class"],
      recordId: record["id"],
      canonicalId: record["canonicalId"],
      kind: record["kind"],
      domain: record["domain"],
      createdAt: record["recordedAt"],
      record,
    })),
  };
}

/** The instance the outbox suites run as. */
export const OWN_INSTANCE = "oc-test";

/** The record id of a test situation from the NDW feed. */
export const situationId = (local: string) => `oc:situation:nl-ndw-events:${local}`;

export interface OwnSituationOptions {
  lon?: number;
  lat?: number;
  license?: string;
  /** An incident by default (a priority entry); `roadworks` is not one. */
  kind?: "incident" | "roadworks";
  /** A carriageway closure effect, which makes any situation a priority entry. */
  closure?: boolean;
  headline?: string;
  revision?: number;
  recordedAt?: string;
  fetchedAt?: string;
}

/** A feed situation this instance sealed, as the write seam stores it. */
export function ownSituation(local: string, opts: OwnSituationOptions = {}): Rec {
  const recordedAt = opts.recordedAt ?? new Date().toISOString();
  const kind = opts.kind ?? "incident";
  const sealed = sealRecord(
    registry,
    {
      id: situationId(local),
      class: "situation",
      kind,
      type: kind === "incident" ? "obstruction" : "works",
      temporality: "live",
      planned: kind === "roadworks",
      certainty: "observed",
      severity: { label: "moderate", source: "derived" },
      headline: [{ lang: "en", text: opts.headline ?? local }],
      validity: { status: "active", start: "2026-07-13T09:00:00Z" },
      effects: opts.closure
        ? [
            {
              id: `${local}/closure`,
              kind: "closure",
              v: 1,
              scope: "carriageway",
              applicability: { kind: "all" },
              compliance: "mandatory",
              normalization: "complete",
            },
          ]
        : [],
      details: { kind, v: 1 },
      location: {
        geometry: { type: "Point", coordinates: [opts.lon ?? 5.1, opts.lat ?? 52.1] },
        extent: "point",
        geometryOrigin: "source",
        fuzziness: "exact",
      },
      provenance: {
        origin: "feed",
        sourceId: "nl-ndw-events",
        sourceFormat: "datex2",
        accessMode: "bulk",
        recordId: local,
        attribution: { provider: "NDW", license: opts.license ?? "CC0-1.0" },
        privacy: { class: "authoritative" },
      },
      freshness: { fetchedAt: opts.fetchedAt ?? "2026-07-13T10:00:00.000Z" },
    },
    { instanceId: OWN_INSTANCE, revision: opts.revision ?? 1, recordedAt },
  );
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
  return sealed.value as Rec;
}

/** Stores a sealed situation as its instance states it, whatever is stored, as the write seam does. */
export async function storeSituation(sql: postgres.Sql, record: Rec): Promise<void> {
  const written = await writeRecord(
    sql,
    { stored: record, asStated: true },
    { registry, instanceId: OWN_INSTANCE, now: record["recordedAt"] as string },
  );
  if (!["created", "updated", "restored"].includes(written.status)) {
    throw new Error(JSON.stringify(written));
  }
}

/** Tombstones a stored situation at its next revision, as the write seam does. */
export async function tombstoneSituation(
  sql: postgres.Sql,
  id: string,
  reason: string,
  at = new Date().toISOString(),
): Promise<void> {
  const source = id.split(":")[2]!;
  await publishSources(sql, [source], (publication) =>
    tombstoneRecords(publication, source, "situation", [id], reason, { registry, now: at }),
  );
}

/**
 * Notes a night's archive built at `builtAt`, as the ingest's build does, and
 * returns it as a page under `baseUrl` names it.
 */
export async function noteArchive(
  sql: postgres.Sql,
  baseUrl: string,
  builtAt: string,
): Promise<ArchiveManifest> {
  const day = builtAt.slice(0, 10);
  const files = {} as Record<RecordClass, ArchiveFile>;
  for (const cls of ["situation", "feature", "offer", "observation"] as const) {
    const name = `archive-${cls}-${day}.parquet`;
    await sql`
      INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
      VALUES (${cls}, ${name}, ${"ab".repeat(32)}, 10, ${builtAt})
      ON CONFLICT (record_class) DO UPDATE SET
        file_name = excluded.file_name, built_at = excluded.built_at`;
    files[cls] = { url: `${baseUrl}/${name}`, sha256: "ab".repeat(32), bytes: 10 };
  }
  return { builtAt, files };
}

/** Backdates a record's journal entries to `msAgo` before `now`. */
export async function setOutboxAge(
  sql: postgres.Sql,
  recordId: string,
  msAgo: number,
  now: string,
): Promise<void> {
  const ts = new Date(Date.parse(now) - msAgo).toISOString();
  await sql`
    UPDATE conditions.federation_outbox
    SET created_at = ${ts}::timestamptz
    WHERE record_id = ${recordId}`;
}
