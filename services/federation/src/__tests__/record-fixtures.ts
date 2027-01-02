/**
 * A peer's record as this instance receives it, and this instance's own
 * stored situations for the outbox suites. Test-only: no runtime module
 * imports this file.
 */
import {
  type Grant,
  heldGrants,
  landCurrentPage,
  nextPageRequest,
} from "@openconditions/federation";
import { type RecordClass, schemaVersions, sealRecord } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  openSourcePublication,
  publishSources,
  tombstoneRecords,
  writeRecord,
} from "@openconditions/storage";
import type postgres from "postgres";
import type { ArchiveFile, ArchiveManifest } from "../archive.js";

type Rec = Record<string, unknown>;

export const registry = productionRegistry();

/** The history of its sources a test peer's entries are of. */
const PEER_EPOCH = "6f3d2c1b-5a49-4e38-9d27-1c0b9a8f7e6d";

/**
 * Holds a current grant of `origin`'s situations of `source`, as a finished
 * walk of nothing leaves it.
 */
export async function holdGrant(sql: postgres.Sql, origin: string, source: string): Promise<void> {
  const selection = { source, coverage: { situation: "current" } };
  const terms = {
    projection: "public",
    rights: { digest: "a".repeat(32), license: "CC0-1.0", attribution: "NDW" },
  } satisfies Pick<Grant, "projection" | "rights">;
  await sql`
    INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, shown_origin, shown_generation, chosen_at, chosen_by)
    VALUES (${source}, ${source}, ${origin}, ${origin}, 1, now(), 'test')`;
  await sql`
    INSERT INTO conditions.peer_grant
      (origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
       authority_generation, state, base, base_version, base_at, polled_at, cadence_sec,
       readings_until, offers_until, records_until, expires_at, shown_until)
    VALUES (${origin}, ${source}, ${sql.json(selection)}, 'test', gen_random_uuid(), 1, ${PEER_EPOCH},
            ${sql.json(terms)}, 1, 'current', 'base', 0, now(), now(), 60,
            now() + interval '30 minutes', now() + interval '1 hour', now() + interval '1 hour',
            now() + interval '7 days', now() + interval '1 hour')`;
}

/** The situations shown of what peers sent, by record id. */
export async function shownSituations(sql: postgres.Sql): Promise<Map<string, string>> {
  const rows = await sql<{ id: string; instance: string }[]>`
    SELECT id, record #>> '{provenance,instanceId}' AS instance
      FROM conditions.peer_situations(now())`;
  return new Map(rows.map((row) => [row.id, row.instance]));
}

/** A feed situation a peer sealed. */
export function peerSituation(
  instanceId: string,
  local: string,
  revision = 1,
  source = "nl-ndw-events",
): Rec {
  const recordedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const sealed = sealRecord(
    registry,
    {
      id: `oc:situation:${source}:${local}`,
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
        sourceId: source,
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

/** Lands a page of `origin` that states one change since the last, at the next version. */
export async function receiveSituation(
  sql: postgres.Sql,
  origin: string,
  record: Rec,
): ReturnType<typeof landCurrentPage> {
  const now = () => new Date().toISOString();
  const ctx = {
    sql,
    registry,
    localInstanceId: OWN_INSTANCE,
    now,
    peerVersions: schemaVersions(registry),
  };
  const [held] = await heldGrants(sql, origin);
  const next = held && (await nextPageRequest(ctx, held));
  if (!next?.grant.walk) throw new Error(`no walk of ${origin} can go on`);
  const { request, grant } = next;
  const version = (grant.base_version ?? 0) + 1;
  return landCurrentPage(ctx, grant, request, {
    type: "CurrentPage",
    protocol: request.protocol,
    origin,
    audience: OWN_INSTANCE,
    history: { epoch: PEER_EPOCH, startedAt: now() },
    grant: request.grant,
    generation: request.generation,
    epoch: request.epoch,
    source: grant.source_id,
    walk: request.walk,
    page: request.page,
    baseVersion: grant.base_version,
    startVersion: version,
    version,
    at: now(),
    evidence: null,
    intervals: [
      {
        class: "situation",
        after: 0,
        through: 998,
        mode: "changes",
        items: [{ at: 998, version, record }],
      },
    ],
    done: { base: `base ${version}`, boundary: null },
  } as never);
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
  fetchedAt?: string;
}

/** A draft of a feed situation of this instance's. */
export function ownSituation(local: string, opts: OwnSituationOptions = {}): Rec {
  const kind = opts.kind ?? "incident";
  return {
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
  };
}

/** Stores a situation of this instance's, as a poll writes it. */
export async function storeSituation(
  sql: postgres.Sql,
  draft: Rec,
  now = new Date().toISOString(),
): Promise<void> {
  const written = await writeRecord(sql, { draft }, { registry, instanceId: OWN_INSTANCE, now });
  if (!["created", "updated", "restored"].includes(written.status)) {
    throw new Error(JSON.stringify(written));
  }
}

/** The cancellation gets the earlier xid but waits until the closure has committed. */
export async function publishThenCancel(sql: postgres.Sql, local: string, lon: number) {
  const source = "nl-ndw-events";
  await sql.begin(async (tx) => {
    await tx`SELECT pg_current_xact_id()`;
    await storeSituation(sql, ownSituation(local, { closure: true, lon }));
    const publication = await openSourcePublication(tx, [source]);
    await tombstoneRecords(publication, source, "situation", [situationId(local)], "cancelled", {
      registry,
      now: new Date().toISOString(),
    });
  });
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
